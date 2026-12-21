import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

const projectId = 'demo-revlet-release';
const address = 'helpdesk@alpha.test';
const hidden = 'hidden@alpha.test';

async function run() {
  const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST || '';
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST || '';
  assert.match(firestoreHost, /^127\.0\.0\.1:\d+$/);
  assert.match(authHost, /^127\.0\.0\.1:\d+$/);
  assert.equal(process.env.FIREBASE_PROJECT_ID, projectId);
  assert.equal(process.env.GOOGLE_APPLICATION_CREDENTIALS, undefined);

  const app = initializeApp({ projectId });
  const db = getFirestore(app);
  const auth = getAuth(app);
  const id = randomUUID();
  const password = randomUUID();
  async function fixture(alias: string) {
    const uid = alias + '-' + id;
    const email = alias + '+' + id + '@alpha.test';
    await auth.createUser({ uid, email, emailVerified: true, password });
    const res = await fetch('http://' + authHost + '/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    });
    assert.equal(res.status, 200);
    const { idToken } = await res.json() as { idToken: string };
    assert.ok(idToken);
    return { uid, idToken };
  }
  try {
    const [desk, owner, other, member] = await Promise.all(
      ['desk', 'owner', 'other', 'member'].map(fixture),
    );
    const a = 'alpha-' + id;
    const b = 'beta-' + id;
    const alpha = db.doc('organizations/' + a);
    const beta = db.doc('organizations/' + b);
    await Promise.all([
      alpha.set({ ownerId: owner.uid, mailServiceActive: true, mailPlanTier: 'pro', memberIds: [desk.uid, member.uid] }),
      beta.set({ ownerId: other.uid, mailServiceActive: true, mailPlanTier: 'pro' }),
      alpha.collection('members').doc(desk.uid).set({ status: 'Active', permissions: ['HelpDesk: Admin'] }),
      alpha.collection('members').doc(member.uid).set({ status: 'Active', permissions: [] }),
    ]);
    const now = new Date();
    const at = now.toISOString();
    const events = alpha.collection('mailDeliveryEvents');
    const batch = db.batch();
    for (let i = 0; i < 51; i++) {
      const key = 'fixture-' + String(i).padStart(2, '0');
      batch.set(events.doc(key), {
        traceId: key, at, channel: 'MX', status: 'Delivered locally',
        sender: 'billing@sender.test', recipients: [address],
        terms: [address, key], subject: 'private subject', body: 'private body',
        headers: 'private headers', attachmentNames: ['private filename'], bcc: [hidden],
      });
    }
    batch.set(beta.collection('mailDeliveryEvents').doc('foreign'), {
      traceId: 'foreign', at, channel: 'MX', status: 'Delivered locally',
      sender: 'outside@beta.test', recipients: [address], terms: [address],
    });
    await batch.commit();

    const { searchMailTrace } = await import('../src/app/actions/mail-trace');
    const filters = { channel: 'MX', status: 'Delivered locally', start: new Date(now.getTime() - 1000).toISOString(), end: at };
    const read = (token: string, org: string, cursor?: { at: string; id: string }) =>
      searchMailTrace(token, org, 'events', address, 1, cursor, filters);
    const page = await read(desk.idToken, a);
    assert.equal(page.rows.length, 50);
    assert.ok(page.cursor);
    const next = await read(desk.idToken, a, page.cursor);
    assert.equal(next.rows.length, 1);
    assert.equal(next.cursor, undefined);
    assert.equal(new Set([...page.rows, ...next.rows].map(r => r.id)).size, 51);
    assert.doesNotMatch(JSON.stringify(page), /private |hidden@|foreign/);
    assert.ok(page.rows.every(r => r.status === 'Delivered locally' && r.recipients[0]?.address === address));
    assert.equal((await searchMailTrace(owner.idToken, a, 'events', 'fixture-03', 1)).rows[0]?.id, 'fixture-03');
    await assert.rejects(() => read(other.idToken, a, page.cursor), /access denied/i);
    await assert.rejects(() => read(desk.idToken, b, page.cursor), /access denied/i);
    await assert.rejects(() => read(member.idToken, a), /insufficient/i);
    for (const source of ['audit', 'quarantine', 'security'] as const) {
      await assert.rejects(() => searchMailTrace(desk.idToken, a, source, '', 1), /insufficient/i);
    }
    for (const actor of [owner, desk, other, member]) {
      const res = await fetch('http://' + firestoreHost + '/v1/projects/' + projectId +
        '/databases/(default)/documents/organizations/' + a + '/mailDeliveryEvents/fixture-01',
        { headers: { Authorization: 'Bearer ' + actor.idToken } });
      assert.equal(res.status, 403);
    }
    await alpha.collection('members').doc(desk.uid).update({ status: 'Suspended' });
    await assert.rejects(() => read(desk.idToken, a), /suspended/i);
    const audit = await alpha.collection('mailAuditLogs').where('action', '==', 'MAIL_LOG_SEARCH').get();
    assert.equal(audit.size, 3);
    for (const doc of audit.docs) assert.doesNotMatch(JSON.stringify(doc.data()), /private |hidden@|helpdesk@/);

    // The emulator does not enforce composite indexes; require the contract in the checked-in config.
    const index = JSON.parse(readFileSync('firestore.indexes.json', 'utf8')).indexes.find((item: { collectionGroup: string }) =>
      item.collectionGroup === 'mailDeliveryEvents');
    assert.deepEqual(index, {
      collectionGroup: 'mailDeliveryEvents', queryScope: 'COLLECTION', fields: [
        { fieldPath: 'terms', arrayConfig: 'CONTAINS' }, { fieldPath: 'at', order: 'DESCENDING' },
      ],
    });
    console.log('Mail trace: verified Help Desk scope, fresh suspension, two-tenant isolation, cursor, redaction, audit, rules and index definition');
  } finally {
    await db.terminate();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
