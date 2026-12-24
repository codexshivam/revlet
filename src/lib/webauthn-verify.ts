import crypto from 'crypto';
import type { NextRequest } from 'next/server';

export interface StoredPasskey {
  id: string;
  label: string;
  createdAt: string;
  publicKeySpki?: string;
  publicKeyAlgorithm?: number;
  signCount?: number;
}

const CREDENTIAL_ID_REGEX = /^[A-Za-z0-9_-]{16,512}$/;

export function isValidCredentialId(id: string): boolean {
  return typeof id === 'string' && CREDENTIAL_ID_REGEX.test(id);
}

function getConfiguredAppUrl(): URL | null {
  const raw = (process.env.NEXT_PUBLIC_APP_URL || '').trim().replace(/\/+$/, '');
  if (!raw) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

export function resolveExpectedRpId(req: NextRequest): string {
  if (process.env.NODE_ENV === 'production') {
    const configured = getConfiguredAppUrl();
    if (configured && configured.protocol === 'https:') {
      return configured.hostname;
    }
    return 'app.revlet.me';
  }
  const host = req.nextUrl.hostname || 'localhost';
  return host === '127.0.0.1' ? 'localhost' : host;
}

export function resolveAllowedOrigins(req: NextRequest): string[] {
  const origins = new Set<string>();
  const configured = getConfiguredAppUrl();

  if (process.env.NODE_ENV === 'production') {
    if (configured && configured.protocol === 'https:') {
      origins.add(configured.origin);
    } else {
      origins.add('https://app.revlet.me');
    }
    return Array.from(origins);
  }

  // Non-production local development origins
  if (configured) {
    origins.add(configured.origin);
  }
  const reqOrigin = req.nextUrl.origin;
  if (reqOrigin && reqOrigin !== 'null') {
    origins.add(reqOrigin);
  }
  const headerOrigin = (req.headers.get('origin') || '').trim();
  if (headerOrigin) {
    try {
      const parsed = new URL(headerOrigin);
      if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
        origins.add(parsed.origin);
      }
    } catch {
      // ignore invalid origin
    }
  }
  return Array.from(origins);
}

function parseClientData(clientDataJSONB64u: string): { raw: Buffer; parsed: any } | null {
  try {
    const raw = Buffer.from(clientDataJSONB64u, 'base64url');
    if (raw.length === 0) return null;
    const parsed = JSON.parse(raw.toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return { raw, parsed };
  } catch {
    return null;
  }
}

function verifyRpIdHashAndFlags(
  authData: Buffer,
  expectedRpId: string,
  requireAttestedData = false
): { ok: true; signCount: number } | { ok: false; error: string } {
  if (authData.length < 37) {
    return { ok: false, error: 'Malformed authenticator data.' };
  }
  const rpIdHash = authData.subarray(0, 32);
  const expectedHash = crypto.createHash('sha256').update(expectedRpId, 'utf8').digest();
  if (!crypto.timingSafeEqual(rpIdHash, expectedHash)) {
    return { ok: false, error: 'Passkey RP ID mismatch.' };
  }
  const flags = authData[32];
  const userPresent = (flags & 0x01) !== 0;
  if (!userPresent) {
    return { ok: false, error: 'Passkey user presence check failed.' };
  }
  if (requireAttestedData && (flags & 0x40) === 0) {
    return { ok: false, error: 'Passkey attestation data missing.' };
  }
  const signCount = authData.readUInt32BE(33);
  return { ok: true, signCount };
}

export function verifyPasskeyRegistration(params: {
  req: NextRequest;
  expectedChallenge: string;
  credentialId: string;
  clientDataJSON: string;
  publicKeySpki: string;
  publicKeyAlgorithm: number;
  authenticatorData?: string;
}): { ok: true; signCount: number } | { ok: false; error: string } {
  if (!isValidCredentialId(params.credentialId)) {
    return { ok: false, error: 'Invalid passkey credential ID format.' };
  }
  if (!params.authenticatorData || !params.authenticatorData.trim()) {
    return { ok: false, error: 'Missing passkey authenticator data.' };
  }
  const cd = parseClientData(params.clientDataJSON);
  if (!cd) {
    return { ok: false, error: 'Invalid passkey clientDataJSON.' };
  }
  if (cd.parsed.type !== 'webauthn.create' || cd.parsed.challenge !== params.expectedChallenge) {
    return { ok: false, error: 'Passkey challenge mismatch.' };
  }
  const allowedOrigins = resolveAllowedOrigins(params.req);
  if (typeof cd.parsed.origin !== 'string' || !allowedOrigins.includes(cd.parsed.origin)) {
    return { ok: false, error: 'Passkey origin mismatch.' };
  }

  if (params.publicKeyAlgorithm !== -7 && params.publicKeyAlgorithm !== -257) {
    return { ok: false, error: 'Unsupported passkey public key algorithm.' };
  }
  if (!params.publicKeySpki.trim()) {
    return { ok: false, error: 'Missing passkey public key.' };
  }
  try {
    const spkiBuf = Buffer.from(params.publicKeySpki, 'base64url');
    const keyObj = crypto.createPublicKey({ key: spkiBuf, format: 'der', type: 'spki' });
    if (params.publicKeyAlgorithm === -7) {
      if (keyObj.asymmetricKeyType !== 'ec' || keyObj.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
        return { ok: false, error: 'Passkey key must be an EC P-256 (prime256v1) key for ES256.' };
      }
    }
    if (params.publicKeyAlgorithm === -257) {
      const modLen = keyObj.asymmetricKeyDetails?.modulusLength ?? 0;
      if (keyObj.asymmetricKeyType !== 'rsa' || modLen < 2048) {
        return { ok: false, error: 'Passkey key must be an RSA key (>= 2048 bits) for RS256.' };
      }
    }
  } catch {
    return { ok: false, error: 'Invalid passkey public key format.' };
  }

  const authBuf = Buffer.from(params.authenticatorData, 'base64url');
  const check = verifyRpIdHashAndFlags(authBuf, resolveExpectedRpId(params.req), true);
  if (!check.ok) return check;

  // Verify attestedCredentialData binds credentialId and includes a COSE public key
  // Layout after 37-byte header: 16-byte AAGUID (37..52), 2-byte credIdLen (53..54), credId (55..55+len), COSE key
  if (authBuf.length < 55) {
    return { ok: false, error: 'Malformed attested credential data.' };
  }
  const credIdLen = authBuf.readUInt16BE(53);
  if (credIdLen === 0 || authBuf.length <= 55 + credIdLen) {
    return { ok: false, error: 'Attested credential data is truncated.' };
  }
function readCborItem(buf: Buffer, offset: number): { value: number | Buffer | Map<number, number | Buffer>; next: number } | null {
  if (offset >= buf.length) return null;
  const initial = buf[offset++];
  const major = initial >> 5;
  const ai = initial & 0x1f;
  let arg: number;
  if (ai < 24) {
    arg = ai;
  } else if (ai === 24) {
    if (offset + 1 > buf.length) return null;
    arg = buf[offset++];
  } else if (ai === 25) {
    if (offset + 2 > buf.length) return null;
    arg = buf.readUInt16BE(offset);
    offset += 2;
  } else if (ai === 26) {
    if (offset + 4 > buf.length) return null;
    arg = buf.readUInt32BE(offset);
    offset += 4;
  } else {
    return null;
  }

  if (major === 0) return { value: arg, next: offset };
  if (major === 1) return { value: -1 - arg, next: offset };
  if (major === 2) {
    if (offset + arg > buf.length) return null;
    return { value: buf.subarray(offset, offset + arg), next: offset + arg };
  }
  if (major === 5) {
    const map = new Map<number, number | Buffer>();
    for (let i = 0; i < arg; i++) {
      const k = readCborItem(buf, offset);
      if (!k || typeof k.value !== 'number') return null;
      const v = readCborItem(buf, k.next);
      if (!v || v.value instanceof Map) return null;
      map.set(k.value, v.value);
      offset = v.next;
    }
    return { value: map, next: offset };
  }
  return null;
}

function coseKeyToSpkiDer(coseBuf: Buffer, expectedAlg: number): Buffer | null {
  const parsed = readCborItem(coseBuf, 0);
  if (!parsed || !(parsed.value instanceof Map)) return null;
  const map = parsed.value;
  const kty = map.get(1);
  const alg = map.get(3);
  if (alg !== expectedAlg) return null;

  if (expectedAlg === -7 && kty === 2) {
    const crv = map.get(-1);
    const x = map.get(-2);
    const y = map.get(-3);
    if (crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) {
      return null;
    }
    const keyObj = crypto.createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: x.toString('base64url'), y: y.toString('base64url') },
      format: 'jwk',
    });
    return keyObj.export({ format: 'der', type: 'spki' });
  }

  if (expectedAlg === -257 && kty === 3) {
    const n = map.get(-1);
    const e = map.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 256 || e.length === 0) {
      return null;
    }
    const keyObj = crypto.createPublicKey({
      key: { kty: 'RSA', n: n.toString('base64url'), e: e.toString('base64url') },
      format: 'jwk',
    });
    return keyObj.export({ format: 'der', type: 'spki' });
  }
  return null;
}

  const attestedCredId = authBuf.subarray(55, 55 + credIdLen);
  const providedCredId = Buffer.from(params.credentialId, 'base64url');
  if (
    attestedCredId.length !== providedCredId.length ||
    !crypto.timingSafeEqual(attestedCredId, providedCredId)
  ) {
    return { ok: false, error: 'Passkey credential ID does not match attested authenticator data.' };
  }

  // Cryptographically verify that the attested COSE public key matches params.publicKeySpki
  const coseKeyBytes = authBuf.subarray(55 + credIdLen);
  const attestedSpkiDer = coseKeyToSpkiDer(coseKeyBytes, params.publicKeyAlgorithm);
  if (!attestedSpkiDer) {
    return { ok: false, error: 'Attested passkey public key could not be verified.' };
  }
  const providedSpkiDer = crypto
    .createPublicKey({ key: Buffer.from(params.publicKeySpki, 'base64url'), format: 'der', type: 'spki' })
    .export({ format: 'der', type: 'spki' });
  if (
    attestedSpkiDer.length !== providedSpkiDer.length ||
    !crypto.timingSafeEqual(attestedSpkiDer, providedSpkiDer)
  ) {
    return { ok: false, error: 'Passkey public key does not match attested authenticator data.' };
  }

  return { ok: true, signCount: check.signCount };
}

export function verifyPasskeyAssertion(params: {
  req: NextRequest;
  expectedChallenge: string;
  passkey: StoredPasskey;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
}): { ok: true; nextSignCount: number } | { ok: false; error: string } {
  if (!isValidCredentialId(params.passkey.id)) {
    return { ok: false, error: 'Invalid passkey credential ID.' };
  }
  if (!params.passkey.publicKeySpki) {
    return {
      ok: false,
      error: 'This passkey was enrolled before signature verification was enabled. Please remove and re-register your passkey.',
    };
  }
  if (!params.authenticatorData || !params.signature) {
    return { ok: false, error: 'Missing passkey authenticator data or signature.' };
  }

  const cd = parseClientData(params.clientDataJSON);
  if (!cd) {
    return { ok: false, error: 'Invalid passkey clientDataJSON.' };
  }
  if (cd.parsed.type !== 'webauthn.get' || cd.parsed.challenge !== params.expectedChallenge) {
    return { ok: false, error: 'Passkey assertion mismatch.' };
  }
  const allowedOrigins = resolveAllowedOrigins(params.req);
  if (typeof cd.parsed.origin !== 'string' || !allowedOrigins.includes(cd.parsed.origin)) {
    return { ok: false, error: 'Passkey origin mismatch.' };
  }

  const authBuf = Buffer.from(params.authenticatorData, 'base64url');
  const rpCheck = verifyRpIdHashAndFlags(authBuf, resolveExpectedRpId(params.req), false);
  if (!rpCheck.ok) {
    return rpCheck;
  }

  // WebAuthn Level 2 §7.2 step 21: detect counter rollback including regression to 0
  const prevCount = typeof params.passkey.signCount === 'number' ? params.passkey.signCount : 0;
  if ((prevCount > 0 || rpCheck.signCount > 0) && rpCheck.signCount <= prevCount) {
    return { ok: false, error: 'Passkey signature counter regression detected.' };
  }

  try {
    const spkiBuf = Buffer.from(params.passkey.publicKeySpki, 'base64url');
    const publicKey = crypto.createPublicKey({ key: spkiBuf, format: 'der', type: 'spki' });
    const clientDataHash = crypto.createHash('sha256').update(cd.raw).digest();
    const signedPayload = Buffer.concat([authBuf, clientDataHash]);
    const signatureBuf = Buffer.from(params.signature, 'base64url');

    const verified = crypto.verify(
      'sha256',
      signedPayload,
      publicKey.asymmetricKeyType === 'ec'
        ? { key: publicKey, dsaEncoding: 'der' }
        : { key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
      signatureBuf
    );
    if (!verified) {
      return { ok: false, error: 'Passkey cryptographic signature verification failed.' };
    }
  } catch {
    return { ok: false, error: 'Passkey signature verification error.' };
  }

  return { ok: true, nextSignCount: rpCheck.signCount };
}
