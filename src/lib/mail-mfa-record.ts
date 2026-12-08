import { loadRuntimeSecret } from '@/lib/security/secret-loader';
import { adminDb } from '@/firebase/admin';
import { encryptToken } from '@/lib/security/encryption';

export function sealSecrets(record: FirebaseFirestore.DocumentData) {
  const sealed = { ...record };
  for (const key of ['totpSecret', 'totpPendingSecret']) {
    if (typeof sealed[key] === 'string' && sealed[key]) {
      const { masked: _masked, ...envelope } = encryptToken(sealed[key]);
      sealed[key] = envelope;
    }
  }
  return sealed;
}

// Move legacy email-keyed records under the immutable mailbox ID on first access.
export async function mailboxMfa(org: FirebaseFirestore.DocumentReference, userId: string, email: string) {
  await loadRuntimeSecret('TOKEN_ENCRYPTION_SECRET');
  const col = org.collection('mailUserMfa');
  const ref = col.doc(userId);
  const legacy = col.doc(encodeURIComponent(email));
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const previous = snap.exists || ref.path === legacy.path ? snap : await tx.get(legacy);
    const data = previous.data();
    if (data?.mailboxId && data.mailboxId !== userId) throw new Error('Mailbox MFA record requires ownership review.');
    if (data && (previous.ref.path !== ref.path || typeof data.totpSecret === 'string' || typeof data.totpPendingSecret === 'string')) {
      const sealed: FirebaseFirestore.DocumentData = { ...sealSecrets(data), mailboxId: userId };
      tx.set(ref, sealed);
      if (previous.ref.path !== ref.path) tx.delete(legacy);
      return sealed;
    }
    return data;
  });
}
