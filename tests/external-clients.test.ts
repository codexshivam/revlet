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

test('submission policy binds the authenticated sender, evaluates decoded MIME and counts a queue retry once', async t => {
  process.env.STALWART_MTA_HOOK_SECRET = 'hook-test';
  process.env.REVLET_MAIL_INTERNAL_SECRET = 'quota-test';
  process.env.MAIL_EXTERNAL_CLIENTS_READY = 'true';
  const owner = 'sender@example.test';
  let actorStatus = 'active';
  const org: Record<string, unknown> = { domain: 'example.test', mailPlanTier: 'pro', mailServiceActive: true, mailOutboundPaused: false };
  const submissions = new Map<string, Record<string, unknown>>();
  const domainUsage = new Map<string, Record<string, unknown>>();
  let quarantine = 0;
  function doc(path: string, data: Record<string, unknown> = {}) {
    return { id: path.split('/').pop(), exists: true, path, get: (key: string) => data[key], data: () => data };
  }
  function collection(path: string) {
    const reference = (p: string) => ({
      ...doc(p), parent: { id: path.split('/').pop(), parent: {
        path: 'organizations/org', collection: (name: string) => collection('organizations/org/' + name),
      } },
      collection: (name: string) => collection(p + '/' + name),
      get: async () => ({ ...(p.includes('mailDomainBindings') ? doc(p, { orgId: 'org' }) : doc(p, org)), ref: reference(p) }),
    });
    return { path, doc: (id: string) => reference(path + '/' + id),
      where() { return this; }, limit() { return this; },
      add: async () => { if (path.endsWith('/mailQuarantine')) quarantine++; return { id: 'saved' }; },
      get: async () => {
        const data = path.endsWith('/mailUsers') ? [{ primaryEmail: owner }] :
          path.endsWith('/mailDlpRules') ? [{ enabled: true, name: 'Restricted term', patternType: 'keyword', patternValue: 'restricted', action: 'quarantine' }] :
          path.endsWith('/mailTransportRules') ? [{ enabled: true, ruleType: 'append_disclaimer', configValue: 'Company footer' }] : [];
        return { size: data.length, empty: !data.length, docs: data.map(d => ({ ...doc(path + '/user', d), ref: reference(path + '/user') })) };
      },
    };
  }
  t.mock.method(adminDb,'collection',collection);
  t.mock.method(adminDb,'runTransaction',async (run: Function) => run({
    get: async (ref: {path:string}) => {
      if (ref.path.includes('/mailDomainBindings/') || ref.path.startsWith('mailDomainBindings/')) return doc(ref.path, { orgId: 'org' });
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
      if (ref.path.includes('/mailDomainUsage/')) {
        const data = domainUsage.get(ref.path);
        return { ...doc(ref.path, data), ref, exists: Boolean(data) };
      }
      if (ref.path.includes('/mailQuotaSubmissions/')) return { ...doc(ref.path,submissions.get(ref.path)), exists: submissions.has(ref.path) };
      return doc(ref.path,org);
    },
    set: (ref: {path:string}, data: Record<string,unknown>) => {
      if (ref.path.includes('/mailQuotaSubmissions/')) submissions.set(ref.path, data);
      if (ref.path.includes('/mailDomainUsage/')) {
        const increment = (data.sent as { operand: number }).operand;
        domainUsage.set(ref.path, { ...data, sent: Number(domainUsage.get(ref.path)?.sent || 0) + increment });
      }
    },
    update: (ref: {path:string},data: Record<string,unknown>) => Object.assign(submissions.get(ref.path) || domainUsage.get(ref.path) || org,data),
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
  assert.equal((await (await replay()).json()).smtpCode, 553);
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

  const webmailId = 'webmail_quota_test';
  const webmailPath = 'organizations/org/mailQuotaSubmissions/' + webmailId;
  const claim = 'c76f3824-300f-4201-8bb8-2f5a18e55876';
  org.mailHourlyLimit = 10;
  const reserveWebmail = () => reserveQuota(new NextRequest('https://app.example.test', {
    method: 'POST', headers: { Authorization: 'Bearer quota-test' }, body: JSON.stringify({
      orgId: 'org', actorUid: 'user', ownerEmail: owner, fromEmail: owner, submissionId: webmailId,
      recipients: ['recipient@example.test'], webmailReservation: true,
    }),
  }));
  assert.equal((await reserveWebmail()).status, 200);
  assert.equal(org.mailDailySent, 2);
  const rejected = submissions.get(webmailPath);
  assert.ok(rejected);
  rejected.dispatchClaim = claim;
  // A manual reset and a new send occurred before the first submission's rejection arrived.
  org.mailDailyQuotaGeneration = 1;
  org.mailMonthlyQuotaGeneration = 1;
  org.mailMonthlySent = 1;
  org.mailHourlyBuckets = Object.fromEntries(Object.keys(org.mailHourlyBuckets as object).map(hour => [hour, 1]));
  const refundWebmail = () => reportQuota(new NextRequest('https://app.example.test', {
    method: 'PATCH', headers: { Authorization: 'Bearer quota-test' }, body: JSON.stringify({
      orgId: 'org', submissionId: webmailId, dispatchClaim: claim, submissionStatus: 'failed', refundUnaccepted: true,
    }),
  }));
  assert.equal((await refundWebmail()).status, 200);
  assert.equal((await refundWebmail()).status, 200);
  assert.equal(org.mailDailySent, 1);
  assert.equal(org.mailMonthlySent, 1);
  const failedReplay = await (await reserveWebmail()).json();
  assert.equal(failedReplay.idempotentReplay, true);
  assert.equal(failedReplay.submissionRecord.submissionStatus, 'failed');
});

test('native Rspamd requests are capped before parsing and accept no verdict from message headers', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected upstream request'); });
  const oldSecret = process.env.STALWART_MTA_HOOK_SECRET;
  process.env.STALWART_MTA_HOOK_SECRET = 'native-fixture';
  t.after(() => {
    if (oldSecret === undefined) delete process.env.STALWART_MTA_HOOK_SECRET;
    else process.env.STALWART_MTA_HOOK_SECRET = oldSecret;
  });
  const request = (body: string) => new NextRequest('https://app.example.test/api/mail/v1/rspamd-webhook', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-stalwart-mta-hook-secret': 'native-fixture',
      'x-spam-action': 'reject',
    },
    body,
  });
  assert.equal((await inboundHook(request('x'.repeat(512 * 1024 + 1)))).status, 413);
  assert.equal((await inboundHook(request('not valid JSON'))).status, 400);
  const native = await inboundHook(request(JSON.stringify({
    context: { stage: 'data' },
    envelope: { to: [{ address: 'recipient@example.test' }] },
    message: { headers: [['X-Spam-Flag', 'YES']], contents: 'Plain text' },
  })));
  assert.deepEqual(await native.json(), { action: 'accept' });
});

test('Stalwart mailbox sync refuses a search result matching only an alias', async t => {
  const { syncStalwartUserPrincipal } = await import('../src/lib/mail-internal');
  const env = { STALWART_BASE_URL: 'https://stalwart.example.test', STALWART_ADMIN_USER: 'fixture', STALWART_ADMIN_TOKEN: 'fixture' };
  for (const [key, value] of Object.entries(env)) {
    const oldValue = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (oldValue === undefined) delete process.env[key];
      else process.env[key] = oldValue;
    });
  }
  t.mock.method(globalThis, 'fetch', async (_input: URL | string, init?: RequestInit) => {
    const [[method, , tag]] = JSON.parse(String(init?.body)).methodCalls;
    switch (method) {
      case 'x:Domain/get':
        return Response.json({ methodResponses: [[method, { list: [{ id: 'domain', name: 'example.test' }] }, tag]] });
      case 'x:Account/query':
        return Response.json({ methodResponses: [[method, { ids: ['someone-else'] }, tag]] });
      case 'x:Account/get':
        return Response.json({ methodResponses: [[method, { list: [{
          id: 'someone-else', emailAddress: 'other@example.test',
          aliases: { '0': { name: 'target', domainId: 'domain' } },
        }] }, tag]] });
      default:
        assert.fail(`Unexpected provider write ${method}`);
    }
  });
  await assert.rejects(syncStalwartUserPrincipal({
    primaryEmail: 'target@example.test', displayName: 'Target', orgUnitPath: '/',
    aliases: [], domain: 'example.test', isCatchAllTarget: false, requireExisting: true,
    expectedPrincipalId: 'someone-else',
  }), /Existing mailbox could not be verified/);
});

test('SNS envelopes lacking required signature fields are rejected before fetching a certificate', async t => {
  const { POST } = await import('../src/app/api/mail/v1/sns-bounce/route');
  const topic = 'arn:aws:sns:ap-south-1:123456789012:mail-fixture';
  const oldTopic = process.env.REVLET_AWS_SNS_BOUNCE_TOPIC_ARNS;
  process.env.REVLET_AWS_SNS_BOUNCE_TOPIC_ARNS = topic;
  t.after(() => {
    if (oldTopic === undefined) delete process.env.REVLET_AWS_SNS_BOUNCE_TOPIC_ARNS;
    else process.env.REVLET_AWS_SNS_BOUNCE_TOPIC_ARNS = oldTopic;
  });
  const outbound = t.mock.method(globalThis, 'fetch', async () => {
    assert.fail('An incomplete SNS envelope should not cause a certificate request');
  });
  const response = await POST(new NextRequest('https://app.example.test/api/mail/v1/sns-bounce', {
    method: 'POST',
    body: JSON.stringify({
      Type: 'Notification', TopicArn: topic, MessageId: 'fixture-event', Message: '{}',
      Signature: 'invalid', SignatureVersion: '2',
      SigningCertURL: 'https://sns.ap-south-1.amazonaws.com/SimpleNotificationService-fixture.pem',
    }),
  }));
  assert.equal(response.status, 403);
  assert.equal(outbound.mock.callCount(), 0);
});

test('Revlet TOTP setup expires and is bound to the Firebase sign-in that requested it', async t => {
  const { handleTotp } = await import('../src/lib/auth/mfa-totp');
  type ActionContext = Parameters<typeof handleTotp>[0];
  const now = Date.now();
  let writes = 0;
  let enrollment = { authTime: 100, expiresAt: now + 60_000, version: 0, stepUpVerified: false };
  const privRef = adminDb.doc('users/test-user/privateMfa/state');
  t.mock.method(adminDb, 'runTransaction', async (callback: Function) => callback({
    get: async (ref: { path: string }) => ref.path === privRef.path
      ? { exists: true, data: () => ({ totpEnrollment: enrollment }) } : { size: 0 },
    set: () => { writes++; },
  }));
  const req = new NextRequest('https://app.example.test/api/auth/mfa');
  const attempt = (auth_time: number) => handleTotp({
    req, uid: 'test-user', email: 'user@example.test', userRef: adminDb.doc('users/test-user'), privRef,
    decoded: { auth_time } as ActionContext['decoded'],
    body: { action: 'totp_enable', code: '123456' },
  });
  const otherSignIn = await attempt(101);
  assert.equal(otherSignIn?.status, 400);
  enrollment = { ...enrollment, expiresAt: now - 1 };
  const expired = await attempt(100);
  assert.equal(expired?.status, 400);
  assert.equal(writes, 0);
});

test('account erasure blocks workspace owners and uses a persistent per-account lock', async t => {
  const { accountErasureRef, enqueueAccountErasure } = await import('../src/lib/account-erasure');
  let ownsWorkspace = true;
  let locked = false;
  let creations = 0;
  const expected = accountErasureRef('user');
  t.mock.method(adminDb, 'runTransaction', async (callback: Function) => callback({
    get: async (ref: { path?: string }) => ref.path === expected.path ? { exists: locked } : { empty: !ownsWorkspace },
    create: (ref: { path: string }, value: Record<string, unknown>) => {
      assert.equal(ref.path, expected.path);
      assert.equal(value.status, 'pending');
      locked = true;
      creations++;
    },
  }));
  assert.equal((await enqueueAccountErasure('user', 'user@example.test')).ok, false);
  ownsWorkspace = false;
  assert.equal((await enqueueAccountErasure('user', 'user@example.test')).ok, true);
  assert.equal((await enqueueAccountErasure('user', 'user@example.test')).ok, true);
  assert.equal(creations, 1);
});

test('conflicting or malformed shared-inbox delegations do not grant access', async () => {
  const { sharedInboxAccess, isMailRouteAvailable } = await import('../src/lib/email/shared-inbox-access');
  const email = 'user@example.test';
  assert.equal(sharedInboxAccess([{ email, accessLevel: 'SEND_AS' }], email), 'SEND_AS');
  assert.equal(sharedInboxAccess([{ email, accessLevel: 'unknown' }], email), undefined);
  assert.equal(sharedInboxAccess([
    { email, accessLevel: 'FULL_ACCESS' }, { email: ' USER@EXAMPLE.TEST ', accessLevel: 'READ_ONLY' },
  ], email), undefined);
  assert.equal(isMailRouteAvailable(undefined), true);
  assert.equal(isMailRouteAvailable('pending'), false);
  assert.equal(isMailRouteAvailable('failed'), false);
});

test('Stalwart receives aliases and only receiving delegates when provisioning a shared mailbox', async t => {
  const { syncStalwartSharedMailboxPrincipal } = await import('../src/lib/mail-internal');
  const env = { STALWART_BASE_URL: 'https://stalwart.example.test', STALWART_ADMIN_USER: 'fixture', STALWART_ADMIN_TOKEN: 'fixture' };
  for (const [key, value] of Object.entries(env)) {
    const oldValue = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (oldValue === undefined) delete process.env[key];
      else process.env[key] = oldValue;
    });
  }
  let existing = false;
  let writes = 0;
  t.mock.method(globalThis, 'fetch', async (_input: URL | string, init?: RequestInit) => {
    const [[method, payload, tag]] = JSON.parse(String(init?.body)).methodCalls;
    const reply = (record: object) => Response.json({ methodResponses: [[method, record, tag]] });
    if (method === 'x:Domain/get') return reply({ list: [{ id: 'primary', name: 'example.test' }, { id: 'secondary', name: 'alias.test' }] });
    if (method === 'x:MailingList/get') return reply({ list: existing ? [{ id: 'shared-id', emailAddress: 'inbox@example.test' }] : [] });
    assert.equal(method, 'x:MailingList/set');
    writes++;
    assert.deepEqual(payload.create.ml0.aliases, { '0': { name: 'help', domainId: 'secondary', enable: true } });
    assert.deepEqual(payload.create.ml0.recipients, { 'reader@example.test': true });
    return reply({ created: { ml0: { id: 'shared-id' } } });
  });
  const input = {
    email: 'inbox@example.test', aliases: ['help@alias.test'], displayName: 'Shared', isCreate: true,
    delegates: [{ email: 'reader@example.test', accessLevel: 'READ_ONLY' as const },
      { email: 'sender@example.test', accessLevel: 'SEND_AS' as const }],
  };
  assert.equal(await syncStalwartSharedMailboxPrincipal(input), 'shared-id');
  existing = true;
  await assert.rejects(syncStalwartSharedMailboxPrincipal(input), /already exists/);
  assert.equal(writes, 1);
});

test('quota reset rejects unknown targets and reconciles active month usage for scheduled requests', async t => {
  const { POST: reset, GET } = await import('../src/app/api/mail/v1/quota/reset/route');
  const previousSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'quota-reset-scheduler-test';
  t.after(() => {
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
  });
  const month = new Date().toISOString().slice(0, 7);
  const org: Record<string, unknown> = { mailMonthlyBucket: month, mailMonthlySent: 500, mailMonthlyOverageSent: 30 };
  let writes = 0;
  const ref = { id: 'org' };
  let filteringByDomain = false;
  const query = {
    where(field: string) {
      if (field === 'domain') filteringByDomain = true;
      return this;
    },
    limit() { return this; },
    get: async () => filteringByDomain ? { size: 0, docs: [] } : { size: 1, docs: [{ id: 'org', ref }] },
  };
  t.mock.method(adminDb, 'collection', (name: string) => {
    if (name === 'mailDomainBindings') return { doc: () => ({ get: async () => ({ exists: false }) }) };
    filteringByDomain = false;
    return query;
  });
  t.mock.method(adminDb, 'runTransaction', async (run: Function) => run({
    get: async () => ({ exists: true, get: () => true, data: () => org }),
    update: (_ref: unknown, fields: Record<string, unknown>) => { writes++; Object.assign(org, fields); },
  }));
  const request = (body?: string) => new NextRequest('https://app.example.test/api/mail/v1/quota/reset', {
    method: 'POST',
    headers: { Authorization: 'Bearer quota-reset-scheduler-test', 'Content-Type': 'application/json' },
    body,
  });

  assert.equal(GET().status, 405);
  assert.equal((await reset(request('{bad json'))).status, 400);
  assert.equal((await reset(request(JSON.stringify({ domain: 'missing.example' })))).status, 404);
  assert.equal(writes, 0);
  const reconciliation = await reset(request(JSON.stringify({ scope: 'all' })));
  assert.equal(reconciliation.status, 200);
  assert.equal(writes, 1);
  assert.equal(org.mailMonthlySent, 500);
  assert.equal(org.mailMonthlyOverageSent, 30);
});
