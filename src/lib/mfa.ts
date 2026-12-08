import { readRuntimeSecret } from '@/lib/security/secret-loader';
import crypto from 'crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function generateTotpSecret(byteLength = 20): string {
  const bytes = crypto.randomBytes(byteLength);
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function decodeBase32(secret: string): Buffer {
  const cleaned = secret.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpCodeForCounter(secret: string, counter: number): string {
  const key = decodeBase32(secret);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
}

/**
 * Verifies a 6-digit TOTP code and returns the matched integer time-step counter
 * so callers can persist `lastTotpStep` and reject replays within the 90s window.
 */
export function verifyTotpCodeStep(
  secret: string,
  code: string,
  window = 1,
  stepSeconds = 30
): number | null {
  const normalized = code.replace(/\s+/g, '').trim();
  if (!/^\d{6}$/.test(normalized)) return null;
  const baseCounter = Math.floor(Date.now() / 1000 / stepSeconds);
  for (let offset = -window; offset <= window; offset++) {
    const step = baseCounter + offset;
    const expected = generateTotpCodeForCounter(secret, step);
    if (
      crypto.timingSafeEqual(
        Buffer.from(expected, 'utf8'),
        Buffer.from(normalized, 'utf8')
      )
    ) {
      return step;
    }
  }
  return null;
}

export function buildOtpAuthUri(accountEmail: string, secret: string, issuer = 'Revlet'): string {
  const label = encodeURIComponent(`${issuer}:${accountEmail}`);
  const iss = encodeURIComponent(issuer);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${iss}&algorithm=SHA1&digits=6&period=30`;
}

function getMfaSigningSecret(): string {
  const secret = readRuntimeSecret('MFA_SIGNING_SECRET').current;
  if (process.env.NODE_ENV === 'production') {
    if (!secret || secret.trim().length < 32) {
      throw new Error('Configuration Error: MFA_SIGNING_SECRET (>=32 bytes) must be set in production.');
    }
    return secret.trim();
  }
  if (!secret) {
    const fallback =
      process.env.TOKEN_ENCRYPTION_SECRET ||
      process.env.REVLET_MAIL_INTERNAL_SECRET ||
      process.env.FIREBASE_SERVICE_ACCOUNT_KEY ||
      '';
    if (!fallback || !fallback.trim()) {
      throw new Error('Server signing secret is not configured for Step-Up MFA.');
    }
    console.warn(
      '[mfa] Dev fallback using non-dedicated secret as MFA signing key; set MFA_SIGNING_SECRET for production safety.'
    );
    return fallback.trim();
  }
  return secret.trim();
}

function deriveSigningKey(secret: string, purpose: 'step_up' | 'mfa_session' | 'otp'): Buffer {
  const infoMap: Record<typeof purpose, string> = {
    step_up: 'revlet-mfa-key',
    mfa_session: 'revlet-mfa-session-key',
    otp: 'revlet-mfa-otp-key',
  };
  return Buffer.from(
    crypto.hkdfSync('sha256', secret, `revlet-mfa-salt:${purpose}`, infoMap[purpose], 32) as ArrayBuffer
  );
}

function getSigningKey(purpose: 'step_up' | 'mfa_session' | 'otp'): Buffer {
  return deriveSigningKey(getMfaSigningSecret(), purpose);
}

function getPreviousSigningKey(purpose: 'step_up' | 'mfa_session' | 'otp'): Buffer | null {
  const prev = readRuntimeSecret('MFA_SIGNING_SECRET').previous;
  if (!prev || prev.length < 32) return null;
  return deriveSigningKey(prev, purpose);
}

function getLegacySigningKey(purpose: 'step_up' | 'mfa_session' | 'otp'): Buffer | null {
  const secret = readRuntimeSecret('MFA_SIGNING_SECRET').current;
  if (!secret || !secret.trim()) return null;
  const infoMap: Record<typeof purpose, string> = {
    step_up: 'revlet-mfa-key',
    mfa_session: 'revlet-mfa-session-key',
    otp: 'revlet-mfa-otp-key',
  };
  return Buffer.from(
    crypto.hkdfSync('sha256', secret.trim(), 'revlet-stepup-salt', infoMap[purpose], 32) as ArrayBuffer
  );
}

export interface StepUpTokenPayload {
  uid: string;
  email: string;
  method: 'totp' | 'passkey' | 'secondary_email' | 'firebase_mfa';
  purpose?: 'step_up' | 'mfa_session';
  ver?: number;
  iat: number;
  exp: number;
}

function signToken(
  payload: Omit<StepUpTokenPayload, 'iat' | 'exp' | 'purpose'>,
  purpose: 'step_up' | 'mfa_session',
  ttlSeconds: number
): string {
  const now = Date.now();
  const fullPayload: StepUpTokenPayload = {
    ...payload,
    purpose,
    iat: now,
    exp: now + ttlSeconds * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSigningKey(purpose))
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyTokenWithPurpose(
  token: string | undefined | null,
  expectedPurpose: 'step_up' | 'mfa_session'
): StepUpTokenPayload | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, providedSig] = parts;
  if (!encoded || !providedSig) return null;

  try {
    // Multi-key verify: current key -> previous rotation key -> legacy static-salt key
    const candidateKeys = [
      getSigningKey(expectedPurpose),
      getPreviousSigningKey(expectedPurpose),
      getLegacySigningKey(expectedPurpose),
    ].filter((k): k is Buffer => k !== null);

    const a = Buffer.from(providedSig, 'utf8');
    let verified = false;
    for (const key of candidateKeys) {
      const expectedSig = crypto
        .createHmac('sha256', key)
        .update(encoded)
        .digest('base64url');
      const b = Buffer.from(expectedSig, 'utf8');
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        verified = true;
        break;
      }
    }
    if (!verified) return null;

    const decoded = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8')
    ) as StepUpTokenPayload;
    if (!decoded || typeof decoded.uid !== 'string' || !decoded.uid) return null;
    if (decoded.purpose && decoded.purpose !== expectedPurpose) return null;
    if (typeof decoded.exp !== 'number' || decoded.exp < Date.now()) return null;
    return decoded;
  } catch {
    return null;
  }
}

export function createStepUpToken(
  payload: Omit<StepUpTokenPayload, 'iat' | 'exp' | 'purpose'>,
  ttlSeconds = 300
): string {
  return signToken(payload, 'step_up', ttlSeconds);
}

export function verifyStepUpToken(token: string | undefined | null, expectedUid: string): StepUpTokenPayload | null {
  const decoded = verifyTokenWithPurpose(token, 'step_up');
  if (!decoded || decoded.uid !== expectedUid) return null;
  return decoded;
}

export function createMfaSessionToken(
  payload: Omit<StepUpTokenPayload, 'iat' | 'exp' | 'purpose'>,
  ttlSeconds = 14 * 24 * 3600
): string {
  return signToken(payload, 'mfa_session', ttlSeconds);
}

export function verifyMfaSessionToken(
  token: string | undefined | null,
  expectedUid?: string
): StepUpTokenPayload | null {
  const decoded = verifyTokenWithPurpose(token, 'mfa_session');
  if (!decoded) return null;
  if (expectedUid && decoded.uid !== expectedUid) return null;
  return decoded;
}

export function hashOtpCode(uid: string, code: string): string {
  const salt = Buffer.concat([getSigningKey('otp'), Buffer.from(`:${uid}`, 'utf8')]);
  return crypto.scryptSync(code.trim(), salt, 32).toString('hex');
}

export function verifyOtpHash(uid: string, code: string, storedHex: string): boolean {
  if (!code || !storedHex || typeof storedHex !== 'string') return false;
  try {
    const b = Buffer.from(storedHex, 'hex');
    if (b.length === 0) return false;
    const candidateKeys = [getSigningKey('otp'), getPreviousSigningKey('otp')].filter(
      (k): k is Buffer => k !== null
    );
    for (const key of candidateKeys) {
      const salt = Buffer.concat([key, Buffer.from(`:${uid}`, 'utf8')]);
      const a = crypto.scryptSync(code.trim(), salt, 32);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}
