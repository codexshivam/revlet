import assert from 'node:assert/strict';
import { test } from 'node:test';
import { argon2Verify } from 'hash-wasm';
import { adminDb } from '../src/firebase/admin';
import { matchesBearer, newDeviceSecret, updateDevices } from '../src/lib/mail-app-passwords';
import { PATCH as reportQuota, POST as reserveQuota } from '../src/app/api/mail/v1/quota/route';
import { NextRequest } from 'next/server';
import { POST as hook } from '../src/app/api/mail/v1/mta-hook/route';
import { POST as inboundHook } from '../src/app/api/mail/v1/rspamd-webhook/route';

test('the inbound DATA hook accepts authenticated Stalwart requests without calling Redis or a scanner', async t => {
  const originalSecret = process.env.STALWART_MTA_HOOK_SECRET;
  process.env.STALWART_MTA_HOOK_SECRET = 'inbound-fixture';
  t.after(() => {
    if (originalSecret === undefined) delete process.env.STALWART_MTA_HOOK_SECRET;
    else process.env.STALWART_MTA_HOOK_SECRET = originalSecret;
  });
  const outgoing = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Native hook unexpectedly made a network request');
  });
  const payload = {
    context: { stage: 'data' },
    envelope: { from: { address: '' }, to: [{ address: 'recipient@example.test' }] },
    message: { headers: [['Subject', 'SMTP fixture']], contents: 'Test body.' },
  };
  const request = (secret: string, body: unknown = payload) => new NextRequest('https://app.example.test', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-stalwart-mta-hook-secret': secret },
    body: JSON.stringify(body),
  });
  assert.equal((await inboundHook(request('invalid'))).status, 401);
  assert.equal((await inboundHook(request('inbound-fixture', { ...payload, message: {} }))).status, 400);
  const accepted = await inboundHook(request('inbound-fixture'));
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { action: 'accept' });
  assert.equal(outgoing.mock.callCount(), 0);
});

test('device secrets are independent and only PHC verifier material needs storage', async () => {
  const a = await newDeviceSecret(), b = await newDeviceSecret();
  assert.match(a.secret, /^rvlt_ap_[\w-]{24}$/);
  assert.notEqual(a.secret, b.secret);
  assert.match(a.hash, /^\$argon2id\$/);
  assert.ok(await argon2Verify({ password: a.secret, hash: a.hash }));
  assert.equal(await argon2Verify({ password: b.secret, hash: a.hash }), false);
});

test('hook rejects absent and incorrect bearer credentials before parsing', async () => {
  process.env.STALWART_MTA_HOOK_SECRET = 'test-hook-secret';
  assert.equal(matchesBearer('Bearer TEST',' TEST\n'), true);
  assert.equal(matchesBearer('Bearer ', ''), false);
  for (const token of ['', 'Basic test-hook-secret', 'Bearer invalid']) {
    assert.equal((await hook(new Request('https://example.test', { method: 'POST', headers: { Authorization: token } }))).status, 401);
  }
});

test('hold suspension and revocation reconcile exact provider credentials', async t => {
  process.env.MAIL_EXTERNAL_CLIENTS_READY = 'true';
  process.env.STALWART_BASE_URL = 'https://provider.invalid';
  process.env.STALWART_ADMIN_USER = 'test';
  process.env.STALWART_ADMIN_TOKEN = 'test';
  process.env.STALWART_PROXY_ADMIN_URL = 'https://proxy.invalid';
  process.env.STALWART_PROXY_ADMIN_TOKEN = 'test';
  let held = true;
  const devices = new Map([['0',{ hash: 'hash', label: 'Device' }]]);
  const prototype = Object.getPrototypeOf(adminDb.doc('organizations/org'));
  t.mock.method(prototype,'get',async () => snap({ stalwartAccountId: 'principal' }));
  t.mock.method(prototype,'delete',async () => undefined);
  const snap = (data: Record<string, unknown>) => ({ exists: true, get: (k: string) => data[k], data: () => data });
  const creds: Record<string, unknown>[] = [];
  let kicks = 0;
  t.mock.method(globalThis, 'fetch', async (url: URL | string, init: RequestInit) => {
    if (String(url).startsWith('https://proxy.invalid/')) { kicks++; return Response.json({ kicked: 1 }); }
    const call = JSON.parse(String(init.body)).methodCalls[0];
    if (call[0] === 'x:Account/get') return Response.json({ methodResponses: [[call[0], { state:'state', list: [{ id: 'principal', emailAddress: 'a@example.test' }] }, call[2]]] });
    assert.equal(call[1].ifInState, 'state');
    creds.push(call[1].update.principal.credentials);
    return Response.json({ methodResponses: [['x:Account/set', { updated: { principal: null } }, 'devices']] });
  });
  t.mock.method(adminDb, 'runTransaction', async (fn: Function) => fn({
    get: async (ref: {path?:string}) => {
      if (ref.path === 'organizations/org') return snap({ mailServiceActive: true });
      if (ref.path?.endsWith('/user')) return snap({ status: 'active', primaryEmail: 'a@example.test', aliases: [], stalwartAccountId: 'principal' });
      if (ref.path?.endsWith('/appPasswords')) return { docs: [...devices].map(([id,entry]) => ({ id, data: () => entry })) };
      return { docs: held ? [snap({ custodianEmails: ['*'] })] : [] };
    }, update() {}, delete(ref: {id:string}) { devices.delete(ref.id); },
    create(ref: {path:string;id:string}, data: {hash:string;label:string}) {
      if (ref.path.includes('/appPasswords/')) devices.set(ref.id,data);
    },
  }));
  await assert.rejects(updateDevices('org','user',{revoke:'missing'}), /Device not found/);
  assert.equal(kicks,0);
  const create = { create: { label: 'Device', id: 'new', hash: 'phc', prefix: 'rvlt_ap_' } };
  await assert.rejects(updateDevices('org','user',create), /legal hold/);
  await updateDevices('org','user','sync');
  assert.deepEqual(creds.pop(), {});
  assert.equal(kicks, 1);
  held = false;
  await updateDevices('org','user','sync');
  assert.deepEqual(creds.pop(), { '0': { '@type': 'Password', secret: 'hash' } });
  await updateDevices('org','user',{ revoke: '0' });
  assert.deepEqual(creds.pop(), {});
  const created = await updateDevices('org','user',create);
  assert.deepEqual(creds.pop(), { '0': { '@type': 'Password', secret: 'phc' } });
  assert.equal(created.devices.length,1);
  assert.ok(created.devices.every(d => !('hash' in d) && !('secret' in d)));
  for (let i=0;i<9;i++) devices.set(String(i),{hash:'hash',label:'Device'});
  await assert.rejects(updateDevices('org','user',create), /Ten devices/);
});

test('device reconciliation succeeds when Stalwart x:Account/get omits state', async t => {
  process.env.MAIL_EXTERNAL_CLIENTS_READY = 'true';
  process.env.STALWART_BASE_URL = 'https://provider.invalid';
  process.env.STALWART_ADMIN_USER = 'test';
  process.env.STALWART_ADMIN_TOKEN = 'test';
  const devices = new Map<string, { hash: string; label: string; prefix?: string; createdAt?: string }>();
  const prototype = Object.getPrototypeOf(adminDb.doc('organizations/org'));
  const snap = (data: Record<string, unknown>) => ({ exists: true, get: (k: string) => data[k], data: () => data });
  t.mock.method(prototype, 'get', async () => snap({ stalwartAccountId: 'ba' }));
  t.mock.method(prototype, 'delete', async () => undefined);
  let setPayload: Record<string, unknown> | undefined;
  t.mock.method(globalThis, 'fetch', async (_url: URL | string, init: RequestInit) => {
    const call = JSON.parse(String(init.body)).methodCalls[0];
    if (call[0] === 'x:Account/get') {
      return Response.json({
        methodResponses: [[call[0], { accountId: 'b', list: [{ id: 'ba', emailAddress: 'shivam@revlet.me' }], notFound: [] }, call[2]]],
      });
    }
    setPayload = call[1];
    return Response.json({ methodResponses: [['x:Account/set', { accountId: 'b', updated: { ba: null } }, 'devices']] });
  });
  t.mock.method(adminDb, 'runTransaction', async (fn: Function) => fn({
    get: async (ref: { path?: string }) => {
      if (ref.path === 'organizations/org') return snap({ mailServiceActive: true });
      if (ref.path?.endsWith('/user')) return snap({ status: 'active', primaryEmail: 'shivam@revlet.me', aliases: [], stalwartAccountId: 'ba' });
      if (ref.path?.endsWith('/appPasswords')) return { docs: [...devices].map(([id, entry]) => ({ id, data: () => entry })) };
      return { docs: [] };
    },
    update() {},
    delete(ref: { id: string }) { devices.delete(ref.id); },
    create(ref: { path: string; id: string }, data: { hash: string; label: string }) {
      if (ref.path.includes('/appPasswords/')) devices.set(ref.id, data);
    },
  }));
  const res = await updateDevices('org', 'user', { create: { id: 'dev1', label: 'Macbook', hash: 'phc', prefix: 'rvlt_ap_' } });
  assert.equal(res.devices.length, 1);
  assert.equal(res.devices[0].label, 'Macbook');
  assert.equal('ifInState' in (setPayload || {}), false);
  assert.deepEqual((setPayload as any)?.update?.ba?.credentials, { '0': { '@type': 'Password', secret: 'phc' } });
});

test('submission policy binds the authenticated sender, evaluates decoded MIME and counts a queue retry once', async t => {
  process.env.STALWART_MTA_HOOK_SECRET = 'hook-test';
  process.env.REVLET_MAIL_INTERNAL_SECRET = 'quota-test';
  process.env.MAIL_EXTERNAL_CLIENTS_READY = 'true';
  const owner = 'sender@example.test';
  let actorStatus = 'active';
  const org: Record<string, unknown> = { mailServiceActive: true, mailOutboundPaused: false, mailPlanTier: 'pro' };
  const submissions = new Map<string, Record<string, unknown>>();
  let quarantine = 0;
  function doc(path: string, data: Record<string, unknown> = {}) {
    return { id: path.split('/').pop(), exists: true, path, get: (key: string) => data[key], data: () => data };
  }
  function collection(path: string) {
    const reference = (p: string) => ({
      ...doc(p), parent: { parent: { path: 'organizations/org' } }, collection: (name: string) => collection(p + '/' + name),
      get: async () => p.includes('mailDomainBindings') ? doc(p,{ orgId: 'org' }) : doc(p,org),
    });
    return { path, doc: (id: string) => reference(path + '/' + id),
      where() { return this; }, limit() { return this; },
      add: async () => { if (path.endsWith('/mailQuarantine')) quarantine++; return { id: 'saved' }; },
      get: async () => {
        const data = path.endsWith('/mailUsers') ? [{ primaryEmail: owner }] :
          path.endsWith('/mailDlpRules') ? [{ enabled: true, name: 'Restricted term', patternType: 'keyword', patternValue: 'restricted', action: 'quarantine' }] :
          path.endsWith('/mailTransportRules') ? [{ enabled: true, ruleType: 'append_disclaimer', configValue: 'Company footer' }] : [];
        return { size: data.length, empty: !data.length, docs: data.map(d => doc(path + '/user',d)) };
      },
    };
  }
  t.mock.method(adminDb,'collection',collection);
  t.mock.method(adminDb,'runTransaction',async (run: Function) => run({
    get: async (ref: {path:string}) => {
      if (ref.path.endsWith('/user')) return doc(ref.path,{ status:actorStatus, primaryEmail: owner });
      if (ref.path.endsWith('/mailLegalHolds')) return { docs: [] };
      if (ref.path.endsWith('/mailGroups')) return {
        docs: [doc(ref.path + '/group', {
          groupEmail: 'recipient@example.test',
          routingStatus: 'active',
          memberEmails: ['internal@example.test', 'external@other.test'],
        })],
      };
      if (ref.path.endsWith('/appPasswords')) return { docs: [doc('device',{label:'device'})] };
      if (ref.path.includes('/mailQuotaSubmissions/')) return { ...doc(ref.path,submissions.get(ref.path)), exists: submissions.has(ref.path) };
      return doc(ref.path,org);
    },
    set: (ref: {path:string}, data: Record<string,unknown>) => submissions.set(ref.path,data),
    update: (ref: {path:string},data: Record<string,unknown>) => Object.assign(submissions.get(ref.path) || org,data),
  }));
  let queueId = 'server-queue';
  let mime: { headers: string[][]; contents: string } | undefined;
  async function send(sender = owner, text = 'hello', extra: string[][] = []) {
    const res = await hook(new Request('https://app.example.test', { method: 'POST', headers: { Authorization:'Bearer hook-test' },
      body: JSON.stringify({ context:{ stage:'data', server:{port:465}, sasl:{login:owner}, tls:{}, queue:{id:queueId} },
        envelope:{ from:{address:sender}, to:[{address:'recipient@example.test'}] },
        message:mime || {headers:[['From',sender],['Content-Transfer-Encoding','base64'],...extra], contents:Buffer.from(text).toString('base64')} }) }));
    return res.json();
  }
  mime = { headers: [['From', owner],['Content-Type','multipart/mixed; boundary=forward']],
    contents: ['--forward','Content-Type: text/plain','','Forwarded message','--forward',
      'Content-Type: message/rfc822','Content-Disposition: attachment; filename="forward.eml"','',
      'Subject: nested','Content-Type: text/plain','','restricted','--forward--',''].join('\r\n') };
  assert.equal((await send()).response.status,550);
  assert.equal(quarantine,1);
  assert.equal(submissions.size,0);
  mime = undefined;
  org.mailOutboundPaused = true;
  assert.equal((await send()).response.status,451);
  org.mailOutboundPaused = false;
  assert.equal((await send('other@example.test')).response.status,550);
  assert.equal((await send(owner,'restricted')).response.status,550);
  assert.equal(quarantine,2);
  assert.equal(submissions.size,0);
  assert.equal((await send()).response.status,553);
  assert.equal(submissions.size,0);
  org.mailApprovedForwardingAddresses=['external@other.test'];
  const clean = await send();
  assert.equal(clean.action,'accept');
  assert.deepEqual([...submissions.values()][0]?.groupRecipients, {
    'recipient@example.test': ['external@other.test'],
  });
  const marker = clean.modifications.find((m: {name?:string}) => m.name === 'X-Revlet-Submission');
  assert.match(marker.value,/^v2\.org\.smtp_[a-f0-9]{64}\.[a-f0-9]{64}$/);
  assert.ok(clean.modifications.some((m: {type:string}) => m.type === 'replaceContents'));
  assert.equal((await send()).action,'accept');
  assert.equal(org.mailDailySent,1);
  const replay = () => reserveQuota(new NextRequest('https://app.example.test', { method: 'POST',
    headers: { Authorization: 'Bearer quota-test' }, body: JSON.stringify({
      orgId: 'org', actorUid: 'user', ownerEmail: owner, fromEmail: owner, submissionId: marker.value.split('.')[2],
      smtpQueueId: 'server-queue', recipients: ['recipient@example.test'],
    }) }));
  for (const status of ['suspended', 'deleted']) {
    actorStatus = status;
    assert.equal((await (await replay()).json()).smtpCode, 553);
    assert.equal(org.mailDailySent, 1);
  }
  actorStatus = 'active';
  org.mailServiceActive = false;
  assert.equal((await (await replay()).json()).smtpCode, 451);
  org.mailServiceActive = true;
  assert.equal((await send(owner,'other',[['X-Revlet-Submission',marker.value]])).response.status,550);
  assert.equal((await send(owner,'other',[['X-SES-CONFIGURATION-SET','other-set']])).response.status,550);
  queueId = 'retry-queue';
  assert.equal((await send()).response.status,451);
  assert.equal(org.mailDailySent,1);
  org.mailHourlyLimit = 1;
  assert.equal((await send(owner,'second message')).response.status,451);
  const refund = () => reportQuota(new NextRequest('https://app.example.test', { method: 'PATCH',
    headers: { Authorization: 'Bearer quota-test' }, body: JSON.stringify({ orgId: 'org', submissionId: marker.value.split('.')[2],
    smtpQueueId: 'server-queue', submissionStatus:'failed', refundUnaccepted:true }) }));
  assert.equal((await refund()).status,200);
  assert.equal((await refund()).status,200);
  assert.equal(org.mailDailySent,0);
  assert.equal((await send()).action,'accept');
  assert.equal(org.mailDailySent,1);
});
