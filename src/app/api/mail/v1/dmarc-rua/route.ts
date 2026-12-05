import { NextRequest, NextResponse } from 'next/server';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';
import { logMailAuditEvent } from '@/lib/mail-internal';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const RUA_HOOK_SECRET = (process.env.STALWART_MTA_HOOK_SECRET || '').trim();

export async function POST(req: NextRequest) {
  try {
    // Verify the hook secret
    const providedSecret = req.headers.get('x-dmarc-rua-secret') || req.headers.get('x-stalwart-mta-hook-secret');
    if (!RUA_HOOK_SECRET || providedSecret !== RUA_HOOK_SECRET) {
      return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }

    const contentType = req.headers.get('content-type') || '';
    let payload: Record<string, any>;

    if (contentType.includes('application/json')) {
      payload = await req.json();
    } else if (contentType.includes('multipart/form-data')) {
      const formData = await req.formData();
      payload = {};
      for (const [key, value] of formData.entries()) {
        if (typeof value === 'string') {
          try {
            payload[key] = JSON.parse(value);
          } catch {
            payload[key] = value;
          }
        }
      }
    } else {
      return NextResponse.json({ ok: false, error: 'Unsupported content type' }, { status: 415 });
    }

    // Validate this is a DMARC RUA report
    const { 
      report_metadata, 
      policy_published, 
      record 
    } = payload;

    if (!report_metadata || !policy_published || !record) {
      return NextResponse.json({ ok: false, error: 'Invalid DMARC RUA format' }, { status: 400 });
    }

    const { org_name, email, report_id, date_range, error } = report_metadata;
    const { domain, adkim, aspf, p, pct, rua, ruf } = policy_published;

    if (!domain) {
      return NextResponse.json({ ok: false, error: 'Missing domain in policy_published' }, { status: 400 });
    }

    const normalizedDomain = domain.toLowerCase().trim();

    // Find organization by domain
    const orgSnap = await adminDb
      .collection('organizations')
      .where('domain', '==', domain)
      .where('mailServiceActive', '==', true)
      .limit(1)
      .get();

    if (orgSnap.empty) {
      // Silently accept for domains not managed by Revlet
      return NextResponse.json({ ok: true, skipped: 'no matching org' });
    }

    const orgId = orgSnap.docs[0].id;
    const orgRef = adminDb.collection('organizations').doc(orgId);

    // Parse records
    const records = Array.isArray(record) ? record : [record];
    const reportDate = date_range?.begin 
      ? new Date(date_range.begin * 1000).toISOString().slice(0, 10)
      : new Date().toISOString().slice(0, 10);

    // Process each record
    const aggregated: Record<string, any> = {};
    
    for (const rec of records) {
      const { row, auth_results, identifiers } = rec;
      const { source_ip, count, disposition, dkim, spf } = row;
      const { header_from } = identifiers || {};
      
      const domainFromHeader = header_from?.toLowerCase().trim() || '';
      const key = `${source_ip}|${disposition}|${dkim}|${spf}|${domainFromHeader}`;
      
      if (!aggregated[key]) {
        aggregated[key] = {
          source_ip,
          count: 0,
          disposition,
          dkim,
          spf,
          header_from: domainFromHeader,
          dkim_aligned: dkim === 'pass',
          spf_aligned: spf === 'pass',
        };
      }
      aggregated[key].count += Number(count) || 0;
    }

    // Store aggregated report
    const reportRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('dmarcReports')
      .doc(`${reportDate}-${report_id}`);

    const reportData = {
      orgId,
      domain,
      reportId: report_id,
      reportOrg: org_name,
      reportEmail: email,
      dateRange: {
        begin: date_range?.begin ? new Date(date_range.begin * 1000).toISOString() : null,
        end: date_range?.end ? new Date(date_range.end * 1000).toISOString() : null,
      },
      policy: {
        domain,
        adkim,
        aspf,
        p,
        pct: Number(pct) || 100,
        rua,
        ruf,
      },
      records: Object.values(aggregated),
      totalRecords: records.length,
      totalCount: Object.values(aggregated).reduce((sum, r) => sum + r.count, 0),
      passCount: Object.values(aggregated).filter(r => r.dkim_aligned && r.spf_aligned && r.disposition === 'none').reduce((sum, r) => sum + r.count, 0),
      failCount: Object.values(aggregated).filter(r => r.disposition !== 'none').reduce((sum, r) => sum + r.count, 0),
      receivedAt: new Date().toISOString(),
      timestamp: FieldValue.serverTimestamp(),
    };

    await adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('dmarcReports')
      .doc(`${reportDate}-${report_id}`)
      .set(reportData);

    // Update daily aggregate
    const dayRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('dmarcDailyStats')
      .doc(reportDate);

    await dayRef.set({
      date: reportDate,
      domain,
      totalCount: FieldValue.increment(Object.values(aggregated).reduce((sum, r) => sum + r.count, 0)),
      passCount: FieldValue.increment(
        Object.values(aggregated).filter(r => r.dkim_aligned && r.spf_aligned && r.disposition === 'none').reduce((sum, r) => sum + r.count, 0)
      ),
      failCount: FieldValue.increment(
        Object.values(aggregated).filter(r => r.disposition !== 'none').reduce((sum, r) => sum + r.count, 0)
      ),
      records: FieldValue.arrayUnion(
        ...Object.values(aggregated).map(r => ({
          source_ip: r.source_ip,
          count: r.count,
          disposition: r.disposition,
          dkim: r.dkim,
          spf: r.spf,
          header_from: r.header_from,
        }))
      ),
      updatedAt: Timestamp.now(),
    }, { merge: true });

    // Log audit
    await logMailAuditEvent({
      orgId,
      actorUid: 'dmarc-rua-engine',
      actorEmail: email,
      action: 'DMARC_RUA_RECEIVED',
      target: domain,
      metadata: { 
        reportId: report_id, 
        records: records.length, 
        totalCount: reportData.totalCount,
        passRate: reportData.totalCount > 0 ? (reportData.passCount / reportData.totalCount * 100).toFixed(1) : 0,
      },
    });

    return NextResponse.json({ ok: true, records: records.length });

  } catch (error: any) {
    console.error('[DMARC RUA] Error:', error);
    return NextResponse.json({ ok: false, error: 'Internal server error' }, { status: 500 });
  }
}