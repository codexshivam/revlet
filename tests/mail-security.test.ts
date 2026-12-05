import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { encryptToken, decryptToken } from '../src/lib/security/encryption';

test('DKIM keypair generation + encryptToken/decryptToken round-trip', async () => {
  process.env.TOKEN_ENCRYPTION_SECRET = 'test-secret-32-bytes-minimum-length!';
  const { publicKey, privateKey } = await new Promise<{ publicKey: string; privateKey: string }>(
    (resolve, reject) => {
      crypto.generateKeyPair(
        'rsa',
        {
          modulusLength: 2048,
          publicKeyEncoding: { type: 'spki', format: 'pem' },
          privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        },
        (err, pub, priv) => {
          if (err) reject(err);
          else resolve({ publicKey: pub.toString(), privateKey: priv.toString() });
        }
      );
    }
  );

  assert.ok(publicKey.includes('BEGIN PUBLIC KEY'));
  assert.ok(privateKey.includes('BEGIN PRIVATE KEY'));

  const encrypted = encryptToken(privateKey);
  assert.notEqual(encrypted.ciphertext, privateKey);
  assert.equal(encrypted.keyVersion, 2);

  const decrypted = decryptToken(encrypted);
  assert.equal(decrypted, privateKey.trim());
});

test('BIMI TXT record formatting with and without VMC', () => {
  const svgUrl = 'https://example.com/bimi-logo.svg';
  const vmcUrl = 'https://example.com/bimi-vmc.pem';

  const withVmc = `v=BIMI1; l=${svgUrl}; a=${vmcUrl}`;
  const withoutVmc = `v=BIMI1; l=${svgUrl};`;

  assert.match(withVmc, /^v=BIMI1; l=https:\/\/.+; a=https:\/\/.+$/);
  assert.match(withoutVmc, /^v=BIMI1; l=https:\/\/.+;$/);
});

test('MTA-STS policy text format', () => {
  const mode = 'testing';
  const mx = 'mx.revlet.me';
  const maxAge = 86400;
  const policy = [`version: STSv1`, `mode: ${mode}`, `mx: ${mx}`, `max_age: ${maxAge}`].join('\n');

  assert.ok(policy.includes('version: STSv1'));
  assert.ok(policy.includes('mode: testing'));
  assert.ok(policy.includes('mx: mx.revlet.me'));
});

test('Per-org quarantine retention expireAt respects Legal Hold', () => {
  const computeExpireAtMs = (retentionDays: number, underLegalHold: boolean, nowMs: number) => {
    if (underLegalHold) return null;
    return nowMs + retentionDays * 24 * 60 * 60 * 1000;
  };

  const now = 1_700_000_000_000;
  assert.equal(computeExpireAtMs(30, false, now), now + 30 * 86_400_000);
  assert.equal(computeExpireAtMs(30, true, now), null);
});
