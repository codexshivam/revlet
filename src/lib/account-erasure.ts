import { createHash, randomUUID } from 'node:crypto';
import { FieldValue, type DocumentReference, type WriteBatch } from 'firebase-admin/firestore';
import { adminAuth, adminDb } from '@/firebase/admin';
import { invalidateOrgCache } from '@/lib/cache/upstash';
import { sendRevletAlertEmail } from '@/lib/revlet-alerts';
import { escapeEmailFieldKey } from '@/lib/team-permissions';

const erasures = () => adminDb.collection('accountErasureLocks');

export function accountErasureRef(uid: string) {
  return erasures().doc(createHash('sha256').update(uid).digest('hex'));
}

export async function enqueueAccountErasure(uid: string, email: string) {
  const ref = accountErasureRef(uid);
  const ok = await adminDb.runTransaction(async tx => {
    const existing = await tx.get(ref);
    if (existing.exists) return true;
    const owned = await tx.get(adminDb.collection('organizations').where('ownerId', '==', uid).limit(1));
    if (!owned.empty) return false;
    tx.create(ref, { uid, email, status: 'pending', createdAt: FieldValue.serverTimestamp() });
    return true;
  });
  return { ok, ref };
}

function isMissingAuthUser(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === 'auth/user-not-found';
}

export async function findPersonalSupportTickets(uid: string) {
  const collection = adminDb.collection('supportTickets');
  const [current, legacy] = await Promise.all([
    collection.where('ownerId', '==', uid).get(),
    collection.where('userId', '==', uid).get(),
  ]);
  const tickets = new Map(current.docs.map(doc => [doc.id, doc]));
  for (const doc of legacy.docs) {
    if (!doc.get('ownerId') && !tickets.has(doc.id)) tickets.set(doc.id, doc);
  }
  return [...tickets.values()];
}

export async function processAccountErasure(ref: DocumentReference): Promise<boolean> {
  const claim = randomUUID();
  const job = await adminDb.runTransaction(async tx => {
    const current = (await tx.get(ref)).data();
    if (!current || current.status !== 'pending' || current.leaseUntil > Date.now()) return current?.status === 'complete' ? 'complete' : null;
    tx.update(ref, { claim, leaseUntil: Date.now() + 5 * 60_000 });
    return { uid: String(current.uid), email: String(current.email) };
  });
  if (!job || job === 'complete') return job === 'complete';
  const { uid, email } = job;

  try {
    try {
      await adminAuth.updateUser(uid, { disabled: true });
      await adminAuth.revokeRefreshTokens(uid);
    } catch (error) {
      if (!isMissingAuthUser(error)) throw error;
    }

    const user = adminDb.collection('users').doc(uid);
    const [memberships, team, tickets] = await Promise.all([
      adminDb.collection('organizations').where('memberIds', 'array-contains', uid).get(),
      adminDb.collection('teamMembers').where('memberUid', '==', uid).get(),
      findPersonalSupportTickets(uid),
    ]);
    const permKey = `memberPermissions.${escapeEmailFieldKey(email)}`;
    const operations: Array<(batch: WriteBatch) => void> = [];
    for (const org of memberships.docs) {
      operations.push(batch => batch.update(org.ref, {
        memberIds: FieldValue.arrayRemove(uid),
        memberEmails: FieldValue.arrayRemove(email),
        [permKey]: FieldValue.delete(),
      }));
      operations.push(batch => batch.delete(org.ref.collection('members').doc(uid)));
    }
    for (const record of team.docs) operations.push(batch => batch.delete(record.ref));
    for (const ticket of tickets) operations.push(batch => batch.update(ticket.ref, {
      ownerId: 'erased',
      userEmail: FieldValue.delete(),
      ownerEmail: FieldValue.delete(),
      userId: FieldValue.delete(),
      name: FieldValue.delete(),
      description: FieldValue.delete(),
      attachments: FieldValue.delete(),
      subject: '[redacted]',
      category: FieldValue.delete(),
      anonymizedAt: FieldValue.serverTimestamp(),
    }));

    for (let start = 0; start < operations.length; start += 400) {
      const batch = adminDb.batch();
      operations.slice(start, start + 400).forEach(write => write(batch));
      await batch.commit();
    }

    await Promise.all(memberships.docs.map(org => invalidateOrgCache(org.id)));
    await adminDb.recursiveDelete(user);
    await adminAuth.deleteUser(uid).catch(error => {
      if (!isMissingAuthUser(error)) throw error;
    });

    const completed = await adminDb.runTransaction(async tx => {
      const current = await tx.get(ref);
      if (current.get('claim') !== claim) return current.get('status') === 'complete' ? 'already_complete' : null;
      const erasedAt = FieldValue.serverTimestamp();
      tx.set(ref, { status: 'complete', erasedAt });
      tx.set(adminDb.collection('system').doc('erasureLogs').collection('records').doc(ref.id), {
        uidHash: ref.id, erasedAt, timestamp: erasedAt,
      });
      return 'completed';
    });
    if (completed === 'completed') {
      await sendRevletAlertEmail({
        to: email, subject: '[Revlet] Your account erasure is complete',
        title: 'Account Erasure Confirmed', subtitle: 'Revlet Platform',
        summaryLines: ['Your personal account data has been erased from Revlet Platform.'],
        details: [{ label: 'Retained records', value: 'Organization-owned data follows the organization’s retention policy.' }],
      }).catch(() => {});
    }
    return Boolean(completed);
  } catch (error) {
    await adminDb.runTransaction(async tx => {
      const current = await tx.get(ref);
      if (current.get('claim') === claim) tx.update(ref, {
        claim: FieldValue.delete(), leaseUntil: FieldValue.delete(),
      });
    }).catch(() => {});
    throw error;
  }
}

export async function retryPendingAccountErasures() {
  const pending = await erasures().where('status', '==', 'pending').limit(5).get();
  const results = await Promise.allSettled(pending.docs.map(doc => processAccountErasure(doc.ref)));
  return {
    completed: results.filter(result => result.status === 'fulfilled' && result.value).length,
    failed: results.filter(result => result.status === 'rejected').length,
  };
}
