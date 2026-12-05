import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';
import { verifyUserOrgAccess, assertStepUpMfa } from '@/app/actions/auth-helper';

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
      auth = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);
    } catch (e: any) {
      return NextResponse.json({ ok: false, error: e.message || 'Unauthorized' }, { status: 403 });
    }

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const orgSnap = await orgRef.get();

    if (!orgSnap.exists) {
      return NextResponse.json({ ok: false, error: 'Organization not found' }, { status: 404 });
    }

    const orgData = orgSnap.data() || {};
    const domain = (orgData.domain || '').toLowerCase().trim();
    const bimi = orgData.bimi || {};

    return NextResponse.json({
      ok: true,
      data: {
        domain,
        bimi: {
          enabled: Boolean(bimi.enabled),
          logoUrl: bimi.logoUrl || null,
          vmcUrl: bimi.vmcUrl || null,
          selector: bimi.selector || 'default',
          publishedAt: bimi.publishedAt || null,
          lastCheckedAt: bimi.lastCheckedAt || null,
          dnsVerified: Boolean(bimi.dnsVerified),
        },
        dmarcStatus: {
          dmarcEnforced: false,
        },
        prerequisites: {
          dmarcEnforced: false,
          logoValid: false,
          vmcValid: false,
        },
      },
    });
  } catch (error: any) {
    return NextResponse.json({ ok: false, error: error.message || 'Internal error' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const authHeader = req.headers.get('authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return NextResponse.json({ ok: false, error: 'Missing bearer token' }, { status: 401 });
    }
    const idToken = authHeader.slice(7);

    const body = await req.json();
    const { orgId, action, logoUrl, vmcUrl, stepUpToken } = body;

    if (!orgId || !action) {
      return NextResponse.json({ ok: false, error: 'Missing orgId or action' }, { status: 400 });
    }

    let auth;
    try {
      auth = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);
    } catch (e: any) {
      return NextResponse.json({ ok: false, error: e.message || 'Unauthorized' }, { status: 403 });
    }

    if (!auth.isOwner) {
      return NextResponse.json({ ok: false, error: 'Only organization owner can manage BIMI' }, { status: 403 });
    }

    assertStepUpMfa(auth.uid, stepUpToken);

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const orgSnap = await orgRef.get();

    if (!orgSnap.exists) {
      return NextResponse.json({ ok: false, error: 'Organization not found' }, { status: 404 });
    }

    const orgData = orgSnap.data() || {};
    const domain = (orgData.domain || '').toLowerCase().trim();

    if (!domain) {
      return NextResponse.json({ ok: false, error: 'Organization has no domain configured' }, { status: 400 });
    }

    if (action === 'validate') {
      if (!logoUrl) {
        return NextResponse.json({ ok: false, error: 'logoUrl is required' }, { status: 400 });
      }

      let logoValid = false;
      let logoSvg = '';
      try {
        const logoRes = await fetch(logoUrl, { method: 'GET', signal: AbortSignal.timeout(10_000) });
        if (logoRes.ok) {
          const contentType = logoRes.headers.get('content-type');
          if (contentType?.includes('svg') || contentType?.includes('xml')) {
            logoSvg = await logoRes.text();
            logoValid = logoSvg.includes('<svg') && logoSvg.includes('</svg>') && logoSvg.includes('<title>');
          }
        }
      } catch {
        logoValid = false;
      }

      let vmcValid = false;
      let vmcData = null;
      if (vmcUrl) {
        try {
          const vmcRes = await fetch(vmcUrl, { method: 'GET', signal: AbortSignal.timeout(10_000) });
          if (vmcRes.ok) {
            const pem = await vmcRes.text();
            vmcValid = pem.includes('BEGIN CERTIFICATE') && pem.includes('END CERTIFICATE');
            vmcData = { url: vmcUrl, pem: pem.slice(0, 200) + '...' };
          }
        } catch {
          vmcValid = false;
        }
      }

      let dmarcEnforced = false;

      return NextResponse.json({
        ok: true,
        data: {
          logoValid,
          vmcValid,
          dmarcEnforced,
          prerequisitesMet: logoValid && (vmcUrl ? vmcValid : true) && dmarcEnforced,
          logoSvgPreview: logoSvg.slice(0, 200),
          vmcData,
        },
      });
    }

    if (action === 'publish') {
      if (!logoUrl) {
        return NextResponse.json({ ok: false, error: 'logoUrl is required' }, { status: 400 });
      }

      let logoValid = false;
      let logoSvg = '';
      try {
        const logoRes = await fetch(logoUrl, { method: 'GET', signal: AbortSignal.timeout(10_000) });
        if (logoRes.ok) {
          const contentType = logoRes.headers.get('content-type');
          if (contentType?.includes('svg') || contentType?.includes('xml')) {
            logoSvg = await logoRes.text();
            logoValid = logoSvg.includes('<svg') && logoSvg.includes('</svg>') && logoSvg.includes('<title>');
          }
        }
      } catch {
        logoValid = false;
      }

      if (!logoValid) {
        return NextResponse.json({ ok: false, error: 'Invalid SVG logo' }, { status: 400 });
      }

      let dmarcEnforced = false;

      const selector = 'default';
      const recordName = `${selector}._bimi`;
      let recordContent = `v=BIMI1; l=${logoUrl}`;
      if (vmcUrl) {
        recordContent += `; a=${vmcUrl}`;
      }

      await adminDb.collection('organizations').doc(orgId).update({
        bimi: {
          enabled: true,
          logoUrl,
          vmcUrl: vmcUrl || null,
          selector: 'default',
          publishedAt: new Date().toISOString(),
          dnsVerified: false,
        },
        updatedAt: new Date().toISOString(),
      });

      const dnsRecord = {
        id: 'bimi-default',
        type: 'TXT',
        name: `${selector}._bimi.${domain}`,
        content: recordContent,
        ttl: 'Auto',
        required: true,
      };

      return NextResponse.json({
        ok: true,
        data: {
          dnsRecord,
          message: 'BIMI record generated. Publish this TXT record in your DNS to enable BIMI.',
          recordContent,
        },
      });
    }

    if (action === 'disable') {
      await adminDb.collection('organizations').doc(orgId).update({
        bimi: {
          enabled: false,
          disabledAt: new Date().toISOString(),
        },
        updatedAt: new Date().toISOString(),
      });

      return NextResponse.json({ ok: true, message: 'BIMI disabled' });
    }

    return NextResponse.json({ ok: false, error: 'Invalid action' }, { status: 400 });
  } catch (error: any) {
    console.error('[BIMI] Error:', error);
    return NextResponse.json({ ok: false, error: error.message || 'Internal error' }, { status: 500 });
  }
}