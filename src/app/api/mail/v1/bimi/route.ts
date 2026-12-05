import { resolveTxt } from 'node:dns/promises';
import { cfFetch } from '@/app/actions/dns-client';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';
import { verifyUserOrgAccess, assertStepUpMfa } from '@/app/actions/auth-helper';

export const dynamic = 'force-dynamic';

async function readTxt(name: string) {
  return (await resolveTxt(name).catch(() => [])).map(parts => parts.join(''));
}

function tags(record: string) {
  return new Map(record.split(';').map(part => {
    const separator = part.indexOf('=');
    return [part.slice(0, separator).trim().toLowerCase(), part.slice(separator + 1).trim()];
  }));
}

async function dmarcEnforced(domain: string) {
  const records = (await readTxt(`_dmarc.${domain}`)).map(tags).filter(record => record.get('v') === 'DMARC1');
  if (records.length !== 1) return false;
  const policy = records[0];
  return /^(quarantine|reject)$/i.test(policy.get('p') || '') && (policy.get('pct') ?? '100') === '100';
}

function httpsAssetUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 2048 || /[;\r\n]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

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
    const enforced = domain ? await dmarcEnforced(domain) : false;
    const bimiRecords = domain ? (await readTxt(`default._bimi.${domain}`)).map(tags)
      .filter(record => record.get('v') === 'BIMI1') : [];
    const [record] = bimiRecords;
    const dnsVerified = bimi.enabled && bimiRecords.length === 1 && record.get('l') === bimi.logoUrl &&
      (record.get('a') || '') === (bimi.vmcUrl || '');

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
          dnsVerified: Boolean(dnsVerified),
          dnsRecordPresent: bimiRecords.length > 0,
        },
        dmarcStatus: {
          dmarcEnforced: enforced,
        },
        prerequisites: {
          dmarcEnforced: enforced,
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

    if (!['validate', 'publish', 'disable'].includes(action)) {
      return NextResponse.json({ ok: false, error: 'Invalid action' }, { status: 400 });
    }

    const logoValid = httpsAssetUrl(logoUrl);
    const vmcValid = httpsAssetUrl(vmcUrl);
    const enforced = action === 'disable' ? false : await dmarcEnforced(domain);
    if (action === 'validate') {
      return NextResponse.json({ ok: true, data: {
        logoValid, vmcValid, dmarcEnforced: enforced, prerequisitesMet: logoValid && (!vmcUrl || vmcValid) && enforced,
      } });
    }
    if (action === 'publish' && (!enforced || !logoValid || (vmcUrl && !vmcValid))) {
      return NextResponse.json({ ok: false, error: 'Publishing requires enforced DMARC and valid HTTPS asset URLs.' }, { status: 400 });
    }

    const name = `default._bimi.${domain}`;
    const content = `v=BIMI1; l=${logoUrl}${vmcUrl ? `; a=${vmcUrl}` : ''}`;
    const zoneId = orgData.cloudflareZoneId;
    let managed = false;
    if (zoneId) {
      const dnsAccess = await verifyUserOrgAccess(idToken, orgId, zoneId);
      if (dnsAccess.cfToken) {
        const endpoint = `/zones/${zoneId}/dns_records`;
        const query = new URLSearchParams({ type: 'TXT', name });
        const result = await cfFetch(`${endpoint}?${query}`, {}, dnsAccess.cfToken);
        if (!result.success || !Array.isArray(result.result)) throw new Error('Could not read BIMI DNS records.');
        const records = result.result.filter((record: { name: string; type: string; content: string }) =>
          record.name === name && record.type === 'TXT' && /^"?v=BIMI1(?:;|$)/i.test(record.content));
        if (records.length > 1) throw new Error('Resolve duplicate BIMI TXT records before making changes.');
        const existing = records[0];
        if (action === 'publish') {
          const updated = await cfFetch(existing ? `${endpoint}/${existing.id}` : endpoint, {
            method: existing ? 'PATCH' : 'POST',
            body: JSON.stringify({ name, type: 'TXT', content, ttl: 1 }),
          }, dnsAccess.cfToken);
          if (!updated.success) throw new Error('Could not publish BIMI DNS.');
        } else if (existing) {
          const removed = await cfFetch(`${endpoint}/${existing.id}`, { method: 'DELETE' }, dnsAccess.cfToken);
          if (!removed.success) throw new Error('Could not remove BIMI DNS.');
        }
        managed = true;
      }
    }

    const now = new Date().toISOString();
    await orgRef.update({
      bimi: action === 'publish'
        ? { enabled: true, logoUrl, vmcUrl: vmcUrl || null, selector: 'default', publishedAt: now }
        : { enabled: false, disabledAt: now },
      updatedAt: now,
    });

    return NextResponse.json({
      ok: true,
      data: {
        managed, name,
        message: managed ? 'Managed DNS updated. Allow time for DNS propagation.' :
          action === 'publish' ? `Publish the generated TXT record at ${name}.` : `Remove the TXT record at ${name} from your DNS provider.`,
      },
    });

  } catch (error: any) {
    console.error('[BIMI] Error:', error);
    return NextResponse.json({ ok: false, error: error.message || 'Internal error' }, { status: 500 });
  }
}