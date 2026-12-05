import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';
import { verifyUserOrgAccess, assertStepUpMfa } from '@/app/actions/auth-helper';
import { encryptToken, decryptToken } from '@/lib/security/encryption';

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

    const auth = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);
    if (!auth.isOwner && !auth.permissions.includes('Email: Admin') && !auth.permissions.includes('Security: Admin') && !auth.permissions.includes('Compliance: Admin')) {
      return NextResponse.json({ ok: false, error: 'Insufficient permissions' }, { status: 403 });
    }

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const orgSnap = await orgRef.get();

    if (!orgSnap.exists) {
      return NextResponse.json({ ok: false, error: 'Organization not found' }, { status: 404 });
    }

    const orgData = orgSnap.data() || {};

    const nextSelector = orgData.dkimSelector === 'revlet2' ? 'revlet1' : 'revlet2';
    const candidate = await orgSnap.ref.collection('privateSecrets').doc(`dkim-${nextSelector}`).get();
    const stagingKeyPublicKey = candidate.get('status') === 'staging'
      ? candidate.get('publicKey')?.replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s/g, '') || null
      : null;

    return NextResponse.json({
      ok: true,
      data: {
        dkimMode: orgData.mailDkimMode || 'easydkim',
        dkimSelector: orgData.dkimSelector || 'revlet1',
        nextSelector,
        stagingKeyPublicKey,
        stagingKeyStatus: stagingKeyPublicKey ? 'staging' : 'none',
        availableSelectors: ['revlet1', 'revlet2'],
        hasPrivateKey: Boolean(orgData.mailDkimPrivateKey),
        publicKey: orgData.mailDkimPublicKey || null,
        selectorUpdatedAt: orgData.dkimSelectorUpdatedAt || null,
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
    const { orgId, action, stepUpToken } = body;

    if (!orgId || !action) {
      return NextResponse.json({ ok: false, error: 'Missing orgId or action' }, { status: 400 });
    }

    const auth = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);
    if (!auth.isOwner) {
      return NextResponse.json({ ok: false, error: 'Only organization owner can manage DKIM keys' }, { status: 403 });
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

    const currentSelector = orgData.dkimSelector || 'revlet1';
    const availableSelectors = ['revlet1', 'revlet2'];
    const currentSelectorIndex = availableSelectors.indexOf(orgData.dkimSelector || 'revlet1');
    const nextSelector = availableSelectors[(availableSelectors.indexOf(orgData.dkimSelector || 'revlet1') + 1) % availableSelectors.length];

    if (action === 'generate') {
      // Generate new 2048-bit RSA keypair
      const { publicKey, privateKey } = await new Promise<{ publicKey: string; privateKey: string }>((resolve, reject) => {
        const nodeCrypto = require('crypto') as typeof import('crypto');
        nodeCrypto.generateKeyPair('rsa', {
          modulusLength: 2048,
          publicKeyEncoding: { type: 'spki', format: 'pem' },
          privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        }, (err: Error | null, pub: string | Buffer, priv: string | Buffer) => {
          if (err) reject(err);
          else resolve({ publicKey: pub.toString(), privateKey: priv.toString() });
        });
      });

      // Store new encrypted key for next selector (not active yet)
      const selectorRef = adminDb.collection('organizations').doc(orgId).collection('privateSecrets').doc(`dkim-${nextSelector}`);
      const privateKeyEncrypted = encryptToken(privateKey);

      await adminDb.runTransaction(async (tx) => {
        tx.set(selectorRef, {
          publicKey,
          privateKeyEncrypted,
          selector: nextSelector,
          generatedAt: new Date().toISOString(),
          status: 'staging',
        }, { merge: true });
      });

      // Provide DNS record for manual or auto-provisioning
      const dkimRecordName = `${nextSelector}._domainkey`;
      const dkimRecordValue = `v=DKIM1; k=rsa; p=${publicKey.replace(/-----BEGIN PUBLIC KEY-----\n|\n-----END PUBLIC KEY-----\n/g, '').replace(/\n/g, '')}`;

      return NextResponse.json({
        ok: true,
        data: {
          selector: nextSelector,
          dkimRecord: {
            name: `${dkimRecordName}.${domain}`,
            type: 'TXT',
            content: dkimRecordValue,
            ttl: 'Auto',
          },
          message: `Generated new key for selector ${nextSelector}. Publish DNS record, then call 'activate' to switch.`,
        },
      });
    }

    if (action !== 'activate') {
      return NextResponse.json({ ok: false, error: 'Invalid action' }, { status: 400 });
    }

    // Activate the staging selector
    const selectorRef = adminDb.collection('organizations').doc(orgId).collection('privateSecrets').doc(`dkim-${nextSelector}`);
    const selectorSnap = await selectorRef.get();

    if (!selectorSnap.exists || selectorSnap.data()?.status !== 'staging') {
      return NextResponse.json({ ok: false, error: `No staging key for selector ${nextSelector}` }, { status: 400 });
    }

    const selectorData = selectorSnap.data() || {};

    // Decrypt private key if needed for BYODKIM activation
    if (orgData.mailDkimMode === 'byodkim' && selectorData.privateKeyEncrypted) {
      const _decryptedPem = decryptToken(selectorData.privateKeyEncrypted);
      // Note: AWS SES BYODKIM PutEmailIdentityDkimSigningAttributes can be invoked here when SESv2 client is wired
      void _decryptedPem;
    }

    // Switch active selector
    await adminDb.runTransaction(async (tx) => {
      // Archive old selector
      const oldSelector = orgData.dkimSelector || 'revlet1';
      const oldSelectorRef = adminDb.collection('organizations').doc(orgId).collection('privateSecrets').doc(`dkim-${oldSelector}`);
      tx.update(oldSelectorRef, { status: 'archived', archivedAt: new Date().toISOString() });

      // Activate new selector
      tx.update(adminDb.collection('organizations').doc(orgId).collection('privateSecrets').doc(`dkim-${nextSelector}`), {
        status: 'active',
        activatedAt: new Date().toISOString(),
      });

      // Update org
      tx.update(adminDb.collection('organizations').doc(orgId), {
        dkimSelector: nextSelector,
        dkimSelectorUpdatedAt: new Date().toISOString(),
        mailDkimPublicKey: selectorData.publicKey,
        mailDkimSelector: nextSelector,
        updatedAt: new Date().toISOString(),
      });
    });

    // Update DNS record in Cloudflare if managed
    // TODO: Auto-provision DNS via Cloudflare API

    return NextResponse.json({
      ok: true,
      data: {
        activeSelector: nextSelector,
        message: `Activated DKIM selector ${nextSelector}. DNS propagation may take up to 48 hours.`,
      },
    });
  } catch (error: any) {
    console.error('[DKIM Keys] Error:', error);
    return NextResponse.json({ ok: false, error: error.message || 'Internal error' }, { status: 500 });
  }
}