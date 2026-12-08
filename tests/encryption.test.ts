import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { encryptToken, decryptToken } from '../src/lib/security/encryption';

type MutableEnv = Record<string, string | undefined>;

function setEnv(key: string, value: string | undefined) {
  (process.env as MutableEnv)[key] = value;
}

function delEnv(key: string) {
  delete (process.env as MutableEnv)[key];
}

// Helper to make a legacy v1 payload (sha256 derivation, no keyVersion)
function makeLegacyPayload(secret: string, token: string) {
  const key = crypto.createHash('sha256').update(secret.trim()).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let ciphertext = cipher.update(token, 'utf8', 'hex');
  ciphertext += cipher.final('hex');
  const tag = cipher.getAuthTag().toString('hex');
  return { ciphertext, iv: iv.toString('hex'), tag };
}

const TEST_SECRET = 'test-secret-that-is-long-enough-for-dev-12345';
const ORIG_NODE_ENV = process.env.NODE_ENV;
const ORIG_TOKEN_SECRET = process.env.TOKEN_ENCRYPTION_SECRET;

test('encryption v2 round-trip', async (t) => {
  setEnv('NODE_ENV', 'development');
  setEnv('TOKEN_ENCRYPTION_SECRET', TEST_SECRET);
  t.after(() => {
    setEnv('NODE_ENV', ORIG_NODE_ENV);
    setEnv('TOKEN_ENCRYPTION_SECRET', ORIG_TOKEN_SECRET);
  });
  const token = 'cf_pat_abcdef1234567890';
  const enc = encryptToken(token);
  assert.equal(enc.keyVersion, 2);
  const dec = decryptToken(enc);
  assert.equal(dec, token);
  assert.notEqual(enc.masked, token);
});

test('decryptToken rejects missing components', async (t) => {
  setEnv('NODE_ENV', 'development');
  setEnv('TOKEN_ENCRYPTION_SECRET', TEST_SECRET);
  t.after(() => {
    setEnv('NODE_ENV', ORIG_NODE_ENV);
    setEnv('TOKEN_ENCRYPTION_SECRET', ORIG_TOKEN_SECRET);
  });
  assert.throws(() => decryptToken({ ciphertext: 'x', iv: 'y', tag: '' }), /Missing required/);
  assert.throws(() => decryptToken({} as any), /Missing required/);
});

test('legacy v1 payload still decrypts (backward compat)', async (t) => {
  setEnv('NODE_ENV', 'development');
  setEnv('TOKEN_ENCRYPTION_SECRET', TEST_SECRET);
  t.after(() => {
    setEnv('NODE_ENV', ORIG_NODE_ENV);
    setEnv('TOKEN_ENCRYPTION_SECRET', ORIG_TOKEN_SECRET);
  });
  const token = 'legacy-token-value';
  const legacy = makeLegacyPayload(TEST_SECRET, token);
  const dec = decryptToken({ ...legacy, keyVersion: 1 });
  assert.equal(dec, token);
  const dec2 = decryptToken(legacy);
  assert.equal(dec2, token);
});

test('production without TOKEN_ENCRYPTION_SECRET throws', (t) => {
  setEnv('NODE_ENV', 'production');
  delEnv('TOKEN_ENCRYPTION_SECRET');
  t.after(() => {
    setEnv('NODE_ENV', ORIG_NODE_ENV);
    setEnv('TOKEN_ENCRYPTION_SECRET', ORIG_TOKEN_SECRET);
  });
  assert.throws(() => encryptToken('token'), /TOKEN_ENCRYPTION_SECRET.*must be set/);
});

test('masked preview hides token', async (t) => {
  setEnv('NODE_ENV', 'development');
  setEnv('TOKEN_ENCRYPTION_SECRET', TEST_SECRET);
  t.after(() => {
    setEnv('NODE_ENV', ORIG_NODE_ENV);
    setEnv('TOKEN_ENCRYPTION_SECRET', ORIG_TOKEN_SECRET);
  });
  const short = encryptToken('short');
  assert.equal(short.masked, '••••••••••');
  const long = encryptToken('abcdefghijklmnopqrstuvwxyz');
  assert.ok(long.masked.startsWith('abc••••••'));
  assert.ok(long.masked.endsWith('wxyz'));
});


test('development refuses to encrypt with an unrelated credential', (t) => {
  const originalCloudflare = process.env.CLOUDFLARE_DNS_TOKEN;
  setEnv('NODE_ENV', 'development');
  delEnv('TOKEN_ENCRYPTION_SECRET');
  setEnv('CLOUDFLARE_DNS_TOKEN', TEST_SECRET);
  t.after(() => {
    setEnv('NODE_ENV', ORIG_NODE_ENV);
    setEnv('TOKEN_ENCRYPTION_SECRET', ORIG_TOKEN_SECRET);
    setEnv('CLOUDFLARE_DNS_TOKEN', originalCloudflare);
  });
  assert.throws(() => encryptToken('token'), /TOKEN_ENCRYPTION_SECRET.*must be set/);
});
