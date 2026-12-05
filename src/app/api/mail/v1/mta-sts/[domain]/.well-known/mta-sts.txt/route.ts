import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';

export const dynamic = 'force-dynamic';

/**
 * GET /api/mail/v1/mta-sts/[domain]/.well-known/mta-sts.txt
 * Serves MTA-STS policy for a domain
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ domain: string }> }) {
  try {
    const resolvedParams = await params;
    const domain = resolvedParams.domain?.toLowerCase().trim().replace(/\.$/, '');
    if (!domain) {
      return NextResponse.json({ ok: false, error: 'Missing domain' }, { status: 400 });
    }

    // Verify domain is managed by Revlet
    const bindingSnap = await adminDb.collection('mailDomainBindings').doc(domain).get();
    if (!bindingSnap.exists) {
      return NextResponse.json({ ok: false, error: 'Domain not managed by Revlet' }, { status: 404 });
    }

    const orgId = bindingSnap.data()?.orgId;
    if (!orgId) {
      return NextResponse.json({ ok: false, error: 'Domain not bound to organization' }, { status: 404 });
    }

    const orgSnap = await adminDb.collection('organizations').doc(orgId).get();
    if (!orgSnap.exists) {
      return NextResponse.json({ ok: false, error: 'Organization not found' }, { status: 404 });
    }

    const orgData = orgSnap.data() || {};

    // Get MTA-STS config from org
    const mtaStsConfig = {
      mode: 'testing',
      mx: 'mx.revlet.me',
      max_age: 86400,
      ...orgData.mtaSts,
    };

    // Generate MTA-STS policy
    const policyLines = [
      `version: STSv1`,
      `mode: ${mtaStsConfig.mode}`,
      `mx: ${mtaStsConfig.mx}`,
      `max_age: ${mtaStsConfig.max_age}`,
    ];

    if (mtaStsConfig.mx2) {
      policyLines.splice(2, 0, `mx: ${mtaStsConfig.mx2}`);
    }

    const policyText = policyLines.join('\n') + '\n';

    return new NextResponse(policyText, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'public, max-age=60',
        'Access-Control-Allow-Origin': '*',
      },
    });
  } catch (error: any) {
    console.error('[MTA-STS] Error:', error);
    return NextResponse.json({ ok: false, error: 'Internal server error' }, { status: 500 });
  }
}