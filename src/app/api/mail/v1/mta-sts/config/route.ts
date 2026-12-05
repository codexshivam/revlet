import { createHash } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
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

    if (!auth.isOwner) {
      return NextResponse.json({ ok: false, error: 'Only organization owner can view MTA-STS config' }, { status: 403 });
    }

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const orgSnap = await orgRef.get();

    if (!orgSnap.exists) {
      return NextResponse.json({ ok: false, error: 'Organization not found' }, { status: 404 });
    }

    const orgData = orgSnap.data() || {};
    const domain = (orgData.domain || '').toLowerCase().trim();
    const mtaSts = {
      mode: 'testing',
      mx: 'mx.revlet.me',
      max_age: 86400,
      ...orgData.mtaSts,
    };
    const policyId = createHash('sha256').update(JSON.stringify([mtaSts.mode, mtaSts.mx, mtaSts.mx2 || '', mtaSts.max_age])).digest('hex').slice(0, 24);

    const txt = domain ? await resolveTxt(`_mta-sts.${domain}`).catch(() => []) : [];
    const dnsVerified = txt.some(record => {
      const tags = record.join('').split(';').map(tag => tag.trim());
      return tags.includes('v=STSv1') && tags.includes(`id=${policyId}`);
    });

    return NextResponse.json({
      ok: true,
      data: {
        domain,
        mtaSts: {
          ...mtaSts,
          dnsVerified,
          policyUrl: `https://mta-sts.${domain}/.well-known/mta-sts.txt`,
          dnsRecords: [
            {
              id: 'mta-sts-txt',
              type: 'TXT',
              name: `_mta-sts.${domain}`,
              content: `v=STSv1; id=${policyId}`,
              ttl: 'Auto',
              required: true,
            },
            {
              id: 'tls-rpt-txt',
              type: 'TXT',
              name: `_smtp._tls.${domain}`,
              content: `v=TLSRPTv1; rua=mailto:tls-rpt@revlet.me`,
              ttl: 'Auto',
              required: true,
            },
          ],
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
    const { orgId, mode, mx, mx2, max_age, stepUpToken } = body;

    if (!orgId) {
      return NextResponse.json({ ok: false, error: 'Missing orgId' }, { status: 400 });
    }

    let auth;
    try {
      auth = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);
    } catch (e: any) {
      return NextResponse.json({ ok: false, error: e.message || 'Unauthorized' }, { status: 403 });
    }

    if (!auth.isOwner) {
      return NextResponse.json({ ok: false, error: 'Only organization owner can update MTA-STS config' }, { status: 403 });
    }

    assertStepUpMfa(auth.uid, stepUpToken);

    if (mode !== undefined && !['testing', 'enforce'].includes(mode)) {
      return NextResponse.json({ ok: false, error: 'Mode must be "testing" or "enforce"' }, { status: 400 });
    }

    const hostname = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
    if (mx !== undefined && (typeof mx !== 'string' || mx.length > 253 || !hostname.test(mx))) {
      return NextResponse.json({ ok: false, error: 'Invalid MX hostname' }, { status: 400 });
    }

    if (mx2 !== undefined && (typeof mx2 !== 'string' || mx2.length > 253 || (mx2 !== '' && !hostname.test(mx2)))) {
      return NextResponse.json({ ok: false, error: 'Invalid MX2 hostname' }, { status: 400 });
    }

    if (max_age !== undefined) {
      const maxAgeNum = Number(max_age);
      if (!Number.isInteger(maxAgeNum) || maxAgeNum < 3600 || maxAgeNum > 31557600) {
        return NextResponse.json({ ok: false, error: 'max_age must be between 3600 and 31557600 seconds' }, { status: 400 });
      }
    }

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const mtaStsUpdate: Record<string, any> = {};
    if (mode !== undefined) mtaStsUpdate['mtaSts.mode'] = mode;
    if (mx !== undefined) mtaStsUpdate['mtaSts.mx'] = mx;
    if (mx2 !== undefined) mtaStsUpdate['mtaSts.mx2'] = mx2;
    if (max_age !== undefined) mtaStsUpdate['mtaSts.max_age'] = Number(max_age);
    mtaStsUpdate['mtaSts.updatedAt'] = new Date().toISOString();

    await orgRef.update(mtaStsUpdate);

    return NextResponse.json({ ok: true });
  } catch (error: any) {
    console.error('[MTA-STS Config Update] Error:', error);
    return NextResponse.json({ ok: false, error: error.message || 'Internal error' }, { status: 500 });
  }
}