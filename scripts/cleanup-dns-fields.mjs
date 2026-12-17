#!/usr/bin/env node
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import fs from 'node:fs';
import path from 'node:path';

const execute = process.argv.includes('--execute');

function initAdmin() {
  if (getApps().length) return getFirestore();
  const keyEnv = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
  if (keyEnv) {
    const cleaned = keyEnv.trim().replace(/^["']|["']$/g, '');
    let parsed;
    try { parsed = JSON.parse(cleaned); } catch { parsed = JSON.parse(Buffer.from(cleaned, 'base64').toString('utf8')); }
    initializeApp({ credential: cert(parsed) });
    return getFirestore();
  }
  const localPath = path.resolve(process.cwd(), '../firebase-adminsdk.json');
  if (fs.existsSync(localPath)) {
    initializeApp({ credential: cert(JSON.parse(fs.readFileSync(localPath, 'utf8'))) });
    return getFirestore();
  }
  throw new Error('No Firebase Admin credentials found.');
}

const DNS_FIELDS = [
  'dnsRequested',
  'dnsMode',
  'cloudflareZoneId',
  'cloudflareZoneName',
  'cloudflareTokenMasked',
  'cloudflareTokenAudit',
  'cloudflareTokenVerifiedAt',
  'cloudflareTokenExpiresOn',
  'cloudflareTokenScopedZone',
  'cloudflareTokenEncrypted',
];

async function main() {
  const db = initAdmin();
  console.log(`[cleanup-dns-fields] Mode: ${execute ? 'EXECUTE' : 'DRY-RUN'}`);

  const orgsSnap = await db.collection('organizations').get();
  let orgsUpdated = 0;
  let snapshotsDeleted = 0;
  let membersUpdated = 0;

  for (const orgDoc of orgsSnap.docs) {
    const data = orgDoc.data() || {};
    const updates = {};
    for (const f of DNS_FIELDS) {
      if (f in data) updates[f] = FieldValue.delete();
    }
    if (data.memberPermissions && typeof data.memberPermissions === 'object') {
      const cleanedMap = {};
      let mapChanged = false;
      for (const [k, v] of Object.entries(data.memberPermissions)) {
        if (Array.isArray(v)) {
          const next = v.filter((p) => !String(p).startsWith('DNS:'));
          if (next.length !== v.length) mapChanged = true;
          cleanedMap[k] = next;
        } else {
          cleanedMap[k] = v;
        }
      }
      if (mapChanged) updates.memberPermissions = cleanedMap;
    }
    if (Object.keys(updates).length > 0) {
      orgsUpdated++;
      if (execute) await orgDoc.ref.update(updates);
    }

    const snapCol = await orgDoc.ref.collection('dns_snapshots').get();
    for (const s of snapCol.docs) {
      snapshotsDeleted++;
      if (execute) await s.ref.delete();
    }

    const cfSecret = orgDoc.ref.collection('secrets').doc('cloudflare');
    if ((await cfSecret.get()).exists) {
      if (execute) await cfSecret.delete();
    }

    const memSnap = await orgDoc.ref.collection('members').get();
    for (const m of memSnap.docs) {
      const perms = Array.isArray(m.data()?.permissions) ? m.data().permissions : [];
      const filtered = perms.filter((p) => !String(p).startsWith('DNS:'));
      if (filtered.length !== perms.length) {
        membersUpdated++;
        if (execute) await m.ref.update({ permissions: filtered });
      }
    }
  }

  const bindingsSnap = await db.collection('system_zone_bindings').get();
  let zoneBindingsDeleted = bindingsSnap.size;
  if (execute) {
    for (const b of bindingsSnap.docs) await b.ref.delete();
  }

  console.log(JSON.stringify({ execute, orgsUpdated, snapshotsDeleted, membersUpdated, zoneBindingsDeleted }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
