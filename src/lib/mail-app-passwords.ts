import { randomBytes, timingSafeEqual } from 'node:crypto';
import { FieldPath, type DocumentReference, type WriteBatch } from 'firebase-admin/firestore';
import { argon2id } from 'hash-wasm';
import { adminDb } from '@/firebase/admin';
import { resolveOrgPlanTier } from '@/lib/revenuecat-plans';
import { callStalwartJmap } from '@/lib/mail-internal';

export function matchesBearer(value: string | null, secret: string | undefined) {
  const primary = secret?.trim();
  if (!primary || !value?.startsWith('Bearer ')) return false;
  const token = Buffer.from(value.slice(7));
  const candidates = [primary];
  if (primary === process.env.REVLET_MAIL_INTERNAL_SECRET?.trim()) {
    const prev = process.env.REVLET_MAIL_INTERNAL_SECRET_PREVIOUS?.trim();
    if (prev) candidates.push(prev);
  }
  return candidates.some((cand) => {
    const expected = Buffer.from(cand);
    return token.length === expected.length && timingSafeEqual(token, expected);
  });
}

export type DeviceChange = { create: { label: string; id: string; hash: string; prefix: string } } | { revoke: string } | 'sync' | 'list';

export async function newDeviceSecret() {
  const secret = 'rvlt_ap_' + randomBytes(18).toString('base64url');
  const hash = await argon2id({ password: secret, salt: randomBytes(16), iterations: 3,
    memorySize: 19456, parallelism: 1, hashLength: 32, outputType: 'encoded' });
  return { secret, hash };
}

async function deviceState(orgId: string, userId: string, change: DeviceChange | 'snapshot') {
  const orgRef = adminDb.collection('organizations').doc(orgId);
  const userRef = orgRef.collection('mailUsers').doc(userId);
  const devices = userRef.collection('appPasswords');
  const job = adminDb.collection('mailDeviceSyncJobs').doc();
  const snapshot = await adminDb.runTransaction(async tx => {
    const [org, user, holds, records] = await Promise.all([
      tx.get(orgRef), tx.get(userRef), tx.get(orgRef.collection('mailLegalHolds').where('status', '==', 'active')),
      tx.get(devices),
    ]);
    if (!user.exists || !org.exists) throw new Error('Mailbox unavailable');
    const addresses = new Set([user.get('primaryEmail'), ...(user.get('aliases') || [])].map(v => String(v || '').toLowerCase().trim()).filter(Boolean));
    const held = holds.docs.some(h => {
      const emails = h.get('custodianEmails') ?? h.get('custodians');
      return h.get('holdAllMailboxes') || !Array.isArray(emails) || !emails.length ||
        emails.some(e => String(e).trim() === '*' || addresses.has(String(e).toLowerCase().trim()));
    });
    const orgStatus = String(org.get('status') || '').toLowerCase();
    const blockedReason = org.get('mailServiceActive') !== true || orgStatus === 'suspended' || orgStatus === 'pending deletion' ||
      user.get('status') !== 'active' ? 'Mailbox inactive' : org.get('mailImapPopEnabled') === false ?
      'Disabled by organization' : held ? 'Mailbox under legal hold' :
      process.env.MAIL_EXTERNAL_CLIENTS_READY !== 'true' ? 'External client access is awaiting server activation' : null;
    const active = new Map(records.docs.map(d => [d.id, d.data()]));
    if (typeof change === 'object' && 'create' in change) {
      if (blockedReason) throw new DeviceError(blockedReason, 403);
      if (active.size >= 10) throw new DeviceError('Ten devices are already registered', 409);
      const { id, ...record } = change.create;
      const entry = { ...record, createdAt: new Date().toISOString() };
      active.set(id, entry);
      tx.create(devices.doc(id), entry);
    }
    if (typeof change === 'object' && 'revoke' in change) {
      if (change.revoke !== 'all' && !active.has(change.revoke)) throw new DeviceError('Device not found', 404);
      for (const id of active.keys()) if (change.revoke === 'all' || change.revoke === id) {
        active.delete(id);
        tx.delete(devices.doc(id));
      }
    }
    if (change !== 'list' && change !== 'snapshot') {
      tx.create(job, { orgId, userId, kick: typeof change === 'object' && 'revoke' in change, createdAt: new Date().toISOString() });
      if (typeof change === 'object' && resolveOrgPlanTier(org.data()) === 'pro') tx.create(orgRef.collection('mailAuditLogs').doc(), {
        actorUid: userId, target: 'create' in change ? change.create.id : change.revoke,
        action: 'create' in change ? 'MAIL_APP_PASSWORD_CREATED' : 'MAIL_APP_PASSWORD_REVOKED',
        createdAt: new Date().toISOString(),
      });
    }
    return { principal: user.get('stalwartAccountId'), email: user.get('primaryEmail'), addresses, credentials: blockedReason ? {} : Object.fromEntries([...active.values()].map((d,i) => [String(i), { '@type': 'Password', secret: d.hash }])), imapPopAllowed: !blockedReason, blockedReason, devices: [...active].map(([id, d]) =>
      ({ id, label: d.label, prefix: d.prefix, createdAt: d.createdAt, lastUsedAt: d.lastUsedAt ?? null })) };
  }, change === 'list' || change === 'snapshot' ? { readOnly: true } : { maxAttempts: 3 });
  return { snapshot, job };
}

async function reconcileMailbox(orgId: string, userId: string, kick: boolean, strip = false) {
  const user = adminDb.collection('organizations').doc(orgId).collection('mailUsers').doc(userId);
  const record = await user.get();
  if (!record.exists) return;
  const principal = record.get('stalwartAccountId');
  if (!principal) throw new Error('Missing provider principal');
  // Read the provider state before the desired state. When the provider returns a
  // directory state token, pass ifInState so a competing write retries cleanly.
  const result = await callStalwartJmap([['x:Account/get', { accountId: 'b', ids: [principal], properties: ['id','emailAddress'] }, 'directory']]);
  const directory = result.find(r => r[0] === 'x:Account/get' && r[2] === 'directory')?.[1];
  const { snapshot } = await deviceState(orgId, userId, 'snapshot');
  if (!directory || snapshot.principal !== principal || !directory.list?.some((a: {id:string; emailAddress:string}) =>
    a.id === principal && a.emailAddress?.toLowerCase() === snapshot.email?.toLowerCase())) throw new Error('Provider mailbox mapping could not be verified');
  const { addresses, blockedReason } = snapshot;
  const credentials = strip ? {} : snapshot.credentials;
  const setArgs: Record<string, unknown> = { accountId: 'b', update: { [principal]: { credentials } } };
  if (typeof directory.state === 'string' && directory.state) setArgs.ifInState = directory.state;
  const response = await callStalwartJmap([['x:Account/set', setArgs, 'devices']]);
  const updated = response.find(r => r[0] === 'x:Account/set' && r[2] === 'devices')?.[1]?.updated;
  if (!Object.prototype.hasOwnProperty.call(updated || {}, principal)) throw new Error('Credential sync failed');
  if (process.env.MAIL_EXTERNAL_CLIENTS_READY === 'true' && (blockedReason || kick)) {
    const url = new URL('/api/v1/connections/kick', process.env.STALWART_PROXY_ADMIN_URL);
    if (url.protocol !== 'https:' || !process.env.STALWART_PROXY_ADMIN_TOKEN) throw new Error('Missing proxy configuration');
    for (const identifier of addresses) {
      const res = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { Authorization: 'Bearer ' + process.env.STALWART_PROXY_ADMIN_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier }) });
      if (!res.ok || !Number.isInteger((await res.json()).kicked)) throw new Error('Could not disconnect active sessions');
    }
  }

}

export async function updateDevices(orgId: string, userId: string, change: DeviceChange) {
  const { snapshot, job } = await deviceState(orgId, userId, change);
  if (change !== 'list') {
    try { await reconcileMailbox(orgId, userId, typeof change === 'object' && 'revoke' in change); }
    catch (error) {
      if (typeof change === 'object' && 'create' in change) {
        const failed = adminDb.collection('organizations').doc(orgId).collection('mailUsers').doc(userId).collection('appPasswords').doc(change.create.id);
        const batch = adminDb.batch();
        batch.delete(failed);
        batch.set(job, { orgId, userId, kick: true, createdAt: new Date().toISOString() });
        await batch.commit();
        await processDeviceSync(job).catch(() => undefined);
      }
      throw error;
    }
    await job.delete();
  }
  const { devices, blockedReason, imapPopAllowed } = snapshot;
  return { devices, blockedReason, imapPopAllowed };
}

export async function migrateDeviceCredentials(orgId: string, userId: string, strip: boolean) {
  await reconcileMailbox(orgId, userId, true, strip);

}

export class DeviceError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export function enqueueDeviceSync(batch: WriteBatch, orgId: string, custodians: string[] = [], userId?: string) {
  const job = adminDb.collection('mailDeviceSyncJobs').doc();
  batch.create(job, { orgId, custodians, ...(userId ? { userId } : {}), cursor: null, createdAt: new Date().toISOString() });
  return job;
}

// Each mailbox is reconciled from current policy. A retry after an interrupted
// batch can safely repeat the last provider write.
export async function processDeviceSync(job: DocumentReference, deadline = Date.now() + 15000) {
  const record = await job.get();
  if (!record.exists) return true;
  const { orgId, userId, kick, custodians: stored } = record.data()!;
  if (userId) {
    await reconcileMailbox(orgId, userId, !!kick);
    await job.delete();
    return true;
  }
  const custodians = Array.isArray(stored) ? stored.map(e => String(e).trim().toLowerCase()) : [];
  const users = adminDb.collection('organizations').doc(orgId).collection('mailUsers')
    .orderBy(FieldPath.documentId()).select('stalwartAccountId', 'primaryEmail', 'aliases').limit(50);
  let fullySynced = true;
  let cursor = record.get('cursor');
  while (Date.now() < deadline) {
    const page = await (cursor ? users.startAfter(cursor) : users).get();
    if (page.empty) { await job.delete(); return fullySynced; }
    for (const user of page.docs) {
      const addresses = [user.get('primaryEmail'), ...(user.get('aliases') || [])];
      if (user.get('stalwartAccountId') && (!custodians.length || custodians.includes('*') || addresses.some(email => custodians.includes(String(email).trim().toLowerCase())))) {
        try { await reconcileMailbox(orgId, user.id, false); }
        catch { fullySynced = false; await adminDb.collection('mailDeviceSyncJobs').add({ orgId, userId: user.id, createdAt: new Date().toISOString() }); }
      }
      cursor = user.id;
      await job.update({ cursor, createdAt: new Date().toISOString() });
      if (Date.now() >= deadline) break;
    }
  }
  return false;
}

export async function retryDeviceSyncJobs() {
  const jobs = await adminDb.collection('mailDeviceSyncJobs').orderBy('createdAt').limit(10).get();
  const deadline = Date.now() + 20000;
  for (const job of jobs.docs) {
    if (Date.now() >= deadline) break;
    try { await processDeviceSync(job.ref, deadline); }
    catch { await job.ref.update({ createdAt: new Date().toISOString() }).catch(() => undefined); }
  }
}
