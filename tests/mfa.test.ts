import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  createStepUpToken,
  verifyStepUpToken,
  createMfaSessionToken,
  verifyMfaSessionToken,
} from '../src/lib/mfa';

type MutableEnv = Record<string, string | undefined>;
function setEnv(key: string, value: string | undefined) {
  (process.env as MutableEnv)[key] = value;
}
function delEnv(key: string) {
  delete (process.env as MutableEnv)[key];
}

const ORIG_NODE_ENV = process.env.NODE_ENV;
const ORIG_MFA_SECRET = process.env.MFA_SIGNING_SECRET;
const TEST_SECRET = 'test-mfa-signing-secret-that-is-long-enough-12345';

test('step_up token rejected as mfa_session (purpose isolation)', async (t) => {
  setEnv('NODE_ENV', 'development');
  setEnv('MFA_SIGNING_SECRET', TEST_SECRET);
  t.after(() => {
    setEnv('NODE_ENV', ORIG_NODE_ENV);
    setEnv('MFA_SIGNING_SECRET', ORIG_MFA_SECRET);
  });
  const token = createStepUpToken({ uid: 'uid1', email: 'a@b.c', method: 'totp' }, 300);
  assert.equal(verifyStepUpToken(token, 'uid1')?.purpose, 'step_up');
  assert.equal(verifyMfaSessionToken(token, 'uid1'), null); // step_up token should NOT verify as mfa_session
});

test('mfa_session token rejected as step_up (purpose isolation)', async (t) => {
  setEnv('NODE_ENV', 'development');
  setEnv('MFA_SIGNING_SECRET', TEST_SECRET);
  t.after(() => {
    setEnv('NODE_ENV', ORIG_NODE_ENV);
    setEnv('MFA_SIGNING_SECRET', ORIG_MFA_SECRET);
  });
  const token = createMfaSessionToken({ uid: 'uid2', email: 'a@b.c', method: 'passkey' }, 300);
  assert.equal(verifyMfaSessionToken(token, 'uid2')?.purpose, 'mfa_session');
  assert.equal(verifyStepUpToken(token, 'uid2'), null); // mfa_session token should NOT verify as step_up
});

test('uid mismatch rejected', async (t) => {
  setEnv('NODE_ENV', 'development');
  setEnv('MFA_SIGNING_SECRET', TEST_SECRET);
  t.after(() => {
    setEnv('NODE_ENV', ORIG_NODE_ENV);
    setEnv('MFA_SIGNING_SECRET', ORIG_MFA_SECRET);
  });
  const token = createStepUpToken({ uid: 'uid3', email: 'a@b.c', method: 'totp' }, 300);
  assert.equal(verifyStepUpToken(token, 'different-uid'), null);
});

test('legacy-signed token accepted in dual-verify window', async (t) => {
  setEnv('NODE_ENV', 'development');
  setEnv('MFA_SIGNING_SECRET', TEST_SECRET);
  t.after(() => {
    setEnv('NODE_ENV', ORIG_NODE_ENV);
    setEnv('MFA_SIGNING_SECRET', ORIG_MFA_SECRET);
  });
  // Manually sign with legacy static salt using the SAME secret (MFA_SIGNING_SECRET)
  const purpose = 'step_up';
  const infoMap = { step_up: 'revlet-mfa-key', mfa_session: 'revlet-mfa-session-key', otp: 'revlet-mfa-otp-key' };
  const legacyKey = Buffer.from(
    crypto.hkdfSync('sha256', TEST_SECRET, 'revlet-stepup-salt', infoMap[purpose], 32) as ArrayBuffer
  );
  const now = Date.now();
  const payload = { uid: 'uid4', email: 'a@b.c', method: 'totp', purpose, iat: now, exp: now + 300_000 };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', legacyKey).update(encoded).digest('base64url');
  const legacyToken = `${encoded}.${sig}`;
  // verifyStepUpToken uses new key primarily, should fall back to legacy
  const result = verifyStepUpToken(legacyToken, 'uid4');
  assert.equal(result?.uid, 'uid4');
});

test('production without MFA_SIGNING_SECRET throws', (t) => {
  setEnv('NODE_ENV', 'production');
  delEnv('MFA_SIGNING_SECRET');
  t.after(() => {
    setEnv('NODE_ENV', ORIG_NODE_ENV);
    setEnv('MFA_SIGNING_SECRET', ORIG_MFA_SECRET);
  });
  // Importing the module triggers getMfaSigningSecret on first use
  // We test via createStepUpToken which calls getSigningKey -> getMfaSigningSecret
  assert.throws(() => createStepUpToken({ uid: 'x', email: 'a@b.c', method: 'totp' }), /must be set in production/);
});
