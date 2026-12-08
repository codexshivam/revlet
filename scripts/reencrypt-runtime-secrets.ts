import { FieldPath, type DocumentData, type Query, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';
import { decryptToken, encryptToken } from '@/lib/security/encryption';
import { loadRuntimeSecret } from '@/lib/security/secret-loader';

const write = process.argv.includes('--apply');
const expected = process.argv.find(value => value.startsWith('--expected-version='))?.split('=')[1];

type Scope = {
  query: Query;
  path: RegExp;
  fields: readonly string[];
  rootEnvelope?: boolean;
};

const scopes: Scope[] = [
  { query: adminDb.collection('organizations'), path: /^organizations\/[^/]+$/, fields: ['cloudflareTokenEncrypted'] },
  { query: adminDb.collectionGroup('secrets'), path: /^organizations\/[^/]+\/secrets\/cloudflare$/, fields: [], rootEnvelope: true },
  { query: adminDb.collectionGroup('privateSecrets'), path: /^organizations\/[^/]+\/privateSecrets\/dkim$/, fields: ['privateKeyEncrypted'] },
  { query: adminDb.collectionGroup('privateMfa'), path: /^users\/[^/]+\/privateMfa\/state$/, fields: ['totpSecretEncrypted', 'totpPendingSecretEncrypted'] },
  { query: adminDb.collectionGroup('mailUserMfa'), path: /^organizations\/[^/]+\/mailUserMfa\/[^/]+$/, fields: ['totpSecret', 'totpPendingSecret'] },
];

function migrate(data: DocumentData | undefined, scope: Scope, version: string): DocumentData {
  if (!data) return {};
  const replace = (value: unknown) => {
    if (!value || typeof value !== 'object' || !('ciphertext' in value)) return undefined;
    const envelope = value as Parameters<typeof decryptToken>[0] & { keyId?: string };
    if (envelope.keyId === version) return undefined;
    const updated = encryptToken(decryptToken(envelope));
    if (updated.keyId !== version) throw new Error('Secret version changed during migration.');
    return updated;
  };
  if (scope.rootEnvelope) return replace(data) ?? {};
  return Object.fromEntries(scope.fields.flatMap(field => {
    const updated = replace(data[field]);
    return updated ? [[field, updated]] : [];
  }));
}

async function main() {
  if (process.env.NODE_ENV !== 'production' || !process.env.TOKEN_ENCRYPTION_SECRET_ARN || !expected) {
    throw new Error('Set the production runtime ARN and pass --expected-version before running.');
  }
  let examined = 0;
  let changes = 0;
  let failures = 0;
  for (const scope of scopes) {
    let cursor: QueryDocumentSnapshot | undefined;
    while (true) {
      const pair = await loadRuntimeSecret('TOKEN_ENCRYPTION_SECRET');
      if (pair.versionId !== expected) throw new Error('The current encryption version does not match the requested version.');
      let query = scope.query.orderBy(FieldPath.documentId()).limit(100);
      if (cursor) query = query.startAfter(cursor);
      const page = await query.get();
      for (const document of page.docs) {
        if (!scope.path.test(document.ref.path)) continue;
        examined++;
        try {
          const changed = write ? await adminDb.runTransaction(async tx => {
            const change = migrate((await tx.get(document.ref)).data(), scope, expected);
            if (!Object.keys(change).length) return false;
            tx.update(document.ref, change);
            return true;
          }) : Object.keys(migrate(document.data(), scope, expected)).length !== 0;
          if (changed) changes++;
        } catch {
          failures++;
        }
      }
      if (page.size < 100) break;
      cursor = page.docs.at(-1);
    }
  }
  console.info(JSON.stringify({ mode: write ? 'apply' : 'dry-run', examined, changes, failures }));
  if (failures) process.exitCode = 1;
}

void main().catch(() => {
  console.error('Encryption migration stopped. Check the configured role, reference, and expected version.');
  process.exitCode = 1;
});
