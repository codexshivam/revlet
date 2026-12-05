import { NextRequest, NextResponse } from 'next/server';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';
import { logMailAuditEvent } from '@/lib/mail-internal';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const TLS_RPT_SECRET = (process.env.STALWART_MTA_HOOK_SECRET || '').trim();

export async function POST(req: NextRequest) {
  try {
    // Verify the hook secret
    const providedSecret = req.headers.get('x-tls-rpt-secret') || req.headers.get('x-stalwart-mta-hook-secret');
    if (!TLS_RPT_SECRET || providedSecret !== TLS_RPT_SECRET) {
      return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }

    const contentType = req.headers.get('content-type') || '';
    let payload: Record<string, any>;

    if (contentType.includes('application/json')) {
      payload = await req.json();
    } else if (contentType.includes('application/tlsrpt+json')) {
      const text = await req.text();
      try {
        payload = JSON.parse(text);
      } catch {
        return NextResponse.json({ ok: false, error: 'Invalid JSON' }, { status: 400 });
      }
    } else {
      return NextResponse.json({ ok: false, error: 'Unsupported content type' }, { status: 415 });
    }

    // Parse TLS-RPT report (RFC 8460)
    const { 
      report_metadata, 
      policies 
    } = payload;

    if (!report_metadata || !policies) {
      return NextResponse.json({ ok: false, error: 'Invalid TLS-RPT format' }, { status: 400 });
    }

    const { organization, date_range, contact } = report_metadata;
    const domain = policies?.[0]?.policy?.domain;

    if (!domain) {
      return NextResponse.json({ ok: false, error: 'Missing domain in policy' }, { status: 400 });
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

    const policiesArray = Array.isArray(policies) ? policies : [policies];

    for (const policy of policiesArray) {
      const { 
        policy: { 
          domain: policyDomain, 
          mode, 
          mx, 
          max_age 
        },
        summary: { 
          total_successful_sessions, 
          total_failure_sessions, 
          failure_details 
        } 
      } = policy;

      // Store TLS-RPT report
      const reportDate = new Date().toISOString().slice(0, 10);
      const reportRef = adminDb
        .collection('organizations')
        .doc(orgId)
        .collection('tlsRptReports')
        .doc(`${new Date().toISOString()}-${Math.random().toString(36).slice(2)}`);

      await reportRef.set({
        orgId,
        domain: policyDomain,
        mode,
        mx: Array.isArray(mx) ? mx : [mx],
        max_age,
        total_successful_sessions: Number(total_successful_sessions) || 0,
        total_failure_sessions: Number(total_failure_sessions) || 0,
        failure_details: Array.isArray(failure_details) ? failure_details : [],
        receivedAt: new Date().toISOString(),
        timestamp: Timestamp.now(),
      });

      // Update daily aggregate
      const dayRef = adminDb
        .collection('organizations')
        .doc(orgId)
        .collection('tlsRptDailyStats')
        .doc(new Date().toISOString().slice(0, 10));

      await dayRef.set({
        date: new Date().toISOString().slice(0, 10),
        domain: policyDomain,
        total_successful_sessions: FieldValue.increment(Number(total_successful_sessions) || 0),
        total_failure_sessions: FieldValue.increment(Number(total_failure_sessions) || 0),
        updatedAt: Timestamp.now(),
      }, { merge: true });

      // Log audit
      await logMailAuditEvent({
        orgId,
        actorUid: 'tls-rpt-engine',
        actorEmail: 'tls-rpt@revlet.me',
        action: 'TLS_RPT_RECEIVED',
        target: policyDomain,
        metadata: { 
          mode, 
          mx: Array.isArray(mx) ? mx : [mx],
          success: total_successful_sessions,
          failures: total_failure_sessions,
        },
      });
    }

    return NextResponse.json({ ok: true });
  } catch (error: any) {
    console.error('[TLS-RPT] Error:', error);
    return NextResponse.json({ ok: false, error: 'Internal server error' }, { status: 500 });
  }
}