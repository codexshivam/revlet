import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NextRequest } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import { handleSecondaryEmail } from '../src/lib/auth/mfa-secondary-email';
import type { MfaActionContext } from '../src/lib/auth/mfa-action-context';
import { adminAuth, adminDb } from '../src/firebase/admin';
import { POST as accountEmail } from '../src/app/api/auth/action-email/route';
import { POST as mailboxMfa } from '../src/app/api/mail/v1/mfa/route';
import { sendWelcomeEmail } from '../src/lib/auth/welcome-email';
import { sendMfaStatusEmail } from '../src/lib/auth/mfa-shared';

test('welcome, verification-code and MFA notifications require SES acceptance', async t => {
  const env = {
    REVLET_AWS_ACCESS_KEY_ID: 'fixture-key',
    REVLET_AWS_SECRET_ACCESS_KEY: 'fixture-secret',
    REVLET_AWS_REGION: 'ap-south-1',
    REVLET_MAIL_INTERNAL_SECRET: 'fixture-mail-secret',
  };
  for (const [name, value] of Object.entries(env)) {
    const original = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
  }

  let verified = false;
  let accepted = false;
  let requests = 0;
  let lastRecipient = '';
  const state: Record<string, unknown> = {};
  const userEmail = 'member@example.test';
  const snapshot = (fields: Record<string, unknown>) => ({ exists: true, get: (key: string) => fields[key] });
  const privateDocument = {
    get: async () => ({ exists: true, data: () => state }),
  };
  const collection = () => ({
    get: async () => ({ size: 0 }),
    doc: (key: string) => key === 'state' ? privateDocument : {
      collection, get: async () => ({ exists: false }),
    },
  });
  t.mock.method(adminDb, 'collection', collection);
  t.mock.method(adminDb, 'runTransaction', async (fn: Function) => fn({
    get: async () => ({
      data: () => state,
      get: (field: string) => field === 'secondaryOtpDispatch.id'
        ? (state.secondaryOtpDispatch as { id?: string } | undefined)?.id : state[field],
    }),
    set: (_ref: unknown, data: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(data)) {
        if (value instanceof FieldValue && value.isEqual(FieldValue.delete())) delete state[key];
        else state[key] = value;
      }
    },
  }));
  t.mock.method(adminDb, 'getAll', async () => [
    snapshot({ mailServiceActive: true }), snapshot({ status: 'active', primaryEmail: userEmail }),
  ]);
  t.mock.method(adminAuth, 'verifyIdToken', async () => ({ uid: 'member', email: userEmail, email_verified: verified }));
  t.mock.method(adminAuth, 'getUser', async () => ({ metadata: { creationTime: new Date().toUTCString() } }));
  t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
    requests++;
    const payload = JSON.parse(String(init?.body));
    assert.match(payload.Content.Simple.Subject.Data, /Revlet/);
    assert.equal(payload.Destination.ToAddresses.length, 1);
    lastRecipient = payload.Destination.ToAddresses[0];
    return Response.json(accepted ? { MessageId: 'ses-fixture-id' } : {});
  });

  const welcome = () => accountEmail(new NextRequest('https://app.example.test/api/auth/action-email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer firebase-fixture' },
    body: JSON.stringify({ type: 'welcome' }),
  }));
  assert.equal((await welcome()).status, 403);
  assert.equal(requests, 0);
  verified = true;
  assert.equal((await welcome()).status, 502);
  assert.equal(state.welcomeEmailSentAt, undefined);

  const otp = () => mailboxMfa(new NextRequest('https://app.example.test/api/mail/v1/mfa', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fixture-mail-secret' },
    body: JSON.stringify({
      action: 'send_email_otp', email: userEmail, targetEmail: 'recovery@example.test',
      orgId: 'workspace', userId: 'member', code: '012345',
    }),
  }));
  assert.equal((await otp()).status, 502);
  await assert.rejects(sendMfaStatusEmail({ to: userEmail, enabled: true }), /delivery failed/);

  accepted = true;
  assert.equal((await (await welcome()).json()).sent, true);
  assert.equal(state.welcomeEmailMessageId, 'ses-fixture-id');
  assert.equal((await (await welcome()).json()).deduplicated, true);
  assert.equal((await (await otp()).json()).sent, true);
  await sendMfaStatusEmail({ to: userEmail, enabled: false });
  assert.equal(requests, 6);

  delete state.welcomeEmailSentAt;
  assert.equal(await sendWelcomeEmail({ uid: 'new-owner', to: 'recovery@example.test', baseUrl: 'https://app.revlet.me' }), 'accepted');
  assert.equal(lastRecipient, 'recovery@example.test');

  state.secondaryEmail = 'recovery@example.test';
  state.secondaryEmailVerified = true;
  state.pendingSecondaryEmail = 'pending@example.test';
  state.secondaryOtpHash = 'previous-code-hash';
  const context = {
    uid: 'member', email: userEmail, privRef: privateDocument,
    body: { action: 'secondary_email_send' },
  } as unknown as MfaActionContext;

  accepted = false;
  assert.equal((await handleSecondaryEmail(context))?.status, 502);
  assert.equal(state.secondaryOtpHash, 'previous-code-hash');
  assert.equal(state.pendingSecondaryEmail, 'pending@example.test');
  accepted = true;
  assert.equal((await handleSecondaryEmail(context))?.status, 200);
  assert.notEqual(state.secondaryOtpHash, 'previous-code-hash');
  assert.equal(lastRecipient, 'recovery@example.test');
  assert.equal(state.pendingSecondaryEmail, undefined);
  assert.equal((await handleSecondaryEmail(context))?.status, 429);
});
