import { readRuntimeSecret } from '@/lib/security/secret-loader';
import crypto from 'crypto';

/**
 * Envelope Encryption Helper using AES-256-GCM.
 * Used for zero-exposure storage of user-provided Cloudflare Scoped API Tokens.
 */

const LEGACY_KEY_VERSION = 1;
const CURRENT_KEY_VERSION = 2;
const HKDF_INFO = 'revlet-token-enc-v2';

function getMasterKey(): Buffer {
  const secret = readRuntimeSecret('TOKEN_ENCRYPTION_SECRET').current;

  if (!secret || Buffer.byteLength(secret.trim()) < 32) {
    throw new Error('Configuration Error: TOKEN_ENCRYPTION_SECRET (>=32 bytes) must be set.');
  }
  // Keep the existing derivation for records written in development.
  if (process.env.NODE_ENV !== 'production') {
    return crypto.createHash('sha256').update(secret.trim()).digest();
  }
  return Buffer.from(crypto.hkdfSync('sha256', secret.trim(), HKDF_INFO, HKDF_INFO, 32));
}

function getPreviousMasterKey(): Buffer | null {
  const prev = readRuntimeSecret('TOKEN_ENCRYPTION_SECRET').previous;
  if (!prev || prev.trim().length === 0) return null;
  return Buffer.from(crypto.hkdfSync('sha256', prev.trim(), 'revlet-token-enc-v2', HKDF_INFO, 32) as ArrayBuffer);
}

export interface EncryptedPayload {
  ciphertext: string;
  iv: string;
  tag: string;
  masked: string;
  keyVersion?: number;
  keyId?: string;
}

export function encryptToken(token: string): EncryptedPayload {
  const cleanToken = token.trim();
  const { versionId } = readRuntimeSecret('TOKEN_ENCRYPTION_SECRET');
  const key = getMasterKey();
  const iv = crypto.randomBytes(12); // Standard 96-bit IV for GCM
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

  let ciphertext = cipher.update(cleanToken, 'utf8', 'hex');
  ciphertext += cipher.final('hex');
  const tag = cipher.getAuthTag().toString('hex');

  const masked =
    cleanToken.length <= 10
      ? '••••••••••'
      : `${cleanToken.slice(0, 3)}••••••${cleanToken.slice(-4)}`;

  return {
    ciphertext,
    iv: iv.toString('hex'),
    tag,
    masked,
    keyVersion: CURRENT_KEY_VERSION,
    ...(versionId ? { keyId: versionId } : {}),
  };
}

export function decryptToken(
  encrypted: { ciphertext: string; iv: string; tag: string; keyVersion?: number }
): string {
  if (!encrypted || !encrypted.ciphertext || !encrypted.iv || !encrypted.tag) {
    throw new Error('Invalid encrypted payload: Missing required cryptographic components.');
  }

  const version = encrypted.keyVersion ?? LEGACY_KEY_VERSION;

  // Candidate keys, tried in order; AES-GCM auth tag tells us which one is right.
  const candidates: Buffer[] = [];
  if (version >= CURRENT_KEY_VERSION) {
    candidates.push(getMasterKey());
    const prev = getPreviousMasterKey();
    if (prev) candidates.push(prev);
    // Dev v2 historically wrote SHA-256-derived records. Former fallback keys are read-only.
    if (process.env.NODE_ENV !== 'production') {
      for (const secret of [readRuntimeSecret('TOKEN_ENCRYPTION_SECRET').previous, process.env.FIREBASE_SERVICE_ACCOUNT_KEY, process.env.CLOUDFLARE_DNS_TOKEN]) {
        if (secret?.trim()) candidates.push(crypto.createHash('sha256').update(secret.trim()).digest());
      }
    }
  } else {
    // Legacy v1: sha256 of whichever secret in the old fallback chain was used at encryption time.
    // Try every configured one so setting a new TOKEN_ENCRYPTION_SECRET does not orphan old data.
    const legacySecrets = [
      readRuntimeSecret('TOKEN_ENCRYPTION_SECRET').current,
      readRuntimeSecret('TOKEN_ENCRYPTION_SECRET').previous,
      process.env.FIREBASE_SERVICE_ACCOUNT_KEY,
      process.env.CLOUDFLARE_DNS_TOKEN,
    ].filter((v): v is string => !!v && v.trim().length > 0);
    for (const sec of legacySecrets) {
      candidates.push(crypto.createHash('sha256').update(sec.trim()).digest());
    }
    if (candidates.length === 0) {
      throw new Error('Cannot decrypt legacy payload: no encryption secret configured.');
    }
  }

  // Older mailbox MFA writers omitted keyVersion even for HKDF-derived records.
  if (encrypted.keyVersion === undefined && version === LEGACY_KEY_VERSION) {
    try { candidates.push(getMasterKey()); } catch { /* Legacy candidates can still be used. */ }
    const previous = getPreviousMasterKey();
    if (previous) candidates.push(previous);
  }

  let lastErr: unknown;
  for (const key of candidates) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(encrypted.iv, 'hex'));
      decipher.setAuthTag(Buffer.from(encrypted.tag, 'hex'));
      let decrypted = decipher.update(encrypted.ciphertext, 'hex', 'utf8');
      decrypted += decipher.final('utf8');
      return decrypted;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Decryption failed.');
}
