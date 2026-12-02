// Run with "npx tsx scripts/backfill-mailbox-mfa.ts" to count legacy records.
// Add --apply to migrate verified records before changing mailbox addresses.
import { adminDb } from '../src/firebase/admin';
import { sealSecrets } from '../src/lib/mail-mfa-record';

async function main() {
  const apply = process.argv.includes('--apply');
  const counts = { eligible: 0, migrated: 0, needsReview: 0, skipped: 0 };
  const records = await adminDb.collectionGroup('mailUserMfa').select('email').get();
  for (const snapshot of records.docs) {
    const org = snapshot.ref.parent.parent;
    const email = String(snapshot.get('email') || '').trim().toLowerCase();
    if (!org || !email || snapshot.id !== encodeURIComponent(email)) {
      counts.skipped++;
      continue;
    }
    const outcome = await adminDb.runTransaction(async tx => {
      const owners = await tx.get(org.collection('mailUsers').where('primaryEmail', '==', email).limit(2));
      if (owners.size !== 1) return 'needsReview';
      const owner = owners.docs[0];
      const target = snapshot.ref.parent.doc(owner.id);
      const [source, existing] = await tx.getAll(snapshot.ref, target);
      if (!source.exists) return 'skipped';
      if (existing.exists || source.get('email') !== email ||
          (source.get('mailboxId') && source.get('mailboxId') !== owner.id)) return 'needsReview';
      if (!apply) return 'eligible';
      tx.create(target, { ...sealSecrets(source.data()!), mailboxId: owner.id });
      tx.delete(source.ref);
      return 'migrated';
    });
    counts[outcome]++;
    if (outcome === 'needsReview') console.warn('Verify mailbox ownership for', snapshot.ref.path);
  }
  console.log(counts);
  if (counts.needsReview) process.exitCode = 2;
}

main().catch(() => {
  console.error('Mailbox MFA backfill did not finish.');
  process.exitCode = 1;
});
