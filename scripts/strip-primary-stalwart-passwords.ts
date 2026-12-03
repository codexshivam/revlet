import { FieldPath, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { adminDb } from '../src/firebase/admin';
import { migrateDeviceCredentials } from '../src/lib/mail-app-passwords';

async function main() {
  const args = process.argv.slice(2);
  const strip = args.includes('--strip-all');
  if (strip === args.includes('--reconcile') || args.some(v => !['--apply','--dry-run','--strip-all','--reconcile'].includes(v)) ||
    (args.includes('--apply') && args.includes('--dry-run'))) throw new Error('Choose --strip-all or --reconcile and optionally --apply.');
  if (!strip && process.env.MAIL_EXTERNAL_CLIENTS_READY !== 'true') throw new Error('Reconciliation requires active external client configuration.');
  const query = adminDb.collectionGroup('mailUsers').orderBy(FieldPath.documentId()).select('status','stalwartAccountId').limit(100);
  let cursor: QueryDocumentSnapshot | undefined;
  let processed = 0, failed = 0;
  for (;;) {
    const page = await (cursor ? query.startAfter(cursor) : query).get();
    if (page.empty) break;
    for (const user of page.docs) {
      const org = user.ref.parent.parent;
      if (!org || org.parent.path !== 'organizations' || user.get('status') === 'deleted') continue;
      try {
        if (!user.get('stalwartAccountId')) throw new Error();
        if (args.includes('--apply')) await migrateDeviceCredentials(org.id,user.id,strip);
        processed++;
      } catch { failed++; console.error('Mailbox requires reconciliation',user.ref.path); }
    }
    cursor = page.docs[page.size-1];
  }
  console.log({ applied: args.includes('--apply'), processed, failed });
  if (failed) process.exitCode = 1;
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
