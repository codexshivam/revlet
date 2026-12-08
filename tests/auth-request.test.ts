import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mfaRequestSchema } from '../src/lib/auth/mfa-request';
import { isSameOriginMfaRequest } from '../src/lib/security/mfa-cookie';
import { readBoundedJson } from '../src/lib/security/request-json';

test('rejects malformed JSON, unsupported media types and oversized streamed bodies', async () => {
  for (const [content, contentType, limit, expected] of [
    ['{', 'application/json', 20, 400],
    ['{}', 'text/plain', 20, 415],
    ['{"a":"éé"}', 'application/json', 11, 413],
  ] as const) {
    const response = await readBoundedJson(new Request('https://app.revlet.me', {
      method: 'POST', body: content, headers: { 'content-type': contentType },
    }), limit);
    assert.equal(response.ok, false);
    if (!response.ok) assert.equal(response.response.status, expected);
  }
});

test('accepts JSON content type parameters and exact byte limits', async () => {
  const result = await readBoundedJson(new Request('https://app.revlet.me', {
    method: 'POST', body: '{}', headers: { 'content-type': 'application/json; charset=utf-8' },
  }), 2);
  assert.deepEqual(result, { ok: true, data: {} });
});

test('MFA rejects unknown actions and oversized WebAuthn data', () => {
  assert.equal(mfaRequestSchema.safeParse({ action: 'unknown' }).success, false);
  assert.equal(mfaRequestSchema.safeParse({ action: 'step_up_verify', method: 'passkey', signature: 'x'.repeat(8193) }).success, false);
  assert.equal(mfaRequestSchema.safeParse({ action: 'totp_disable', stepUpToken: 'abc' }).success, true);
});

test('MFA rejects foreign origins even if the request claims same-origin fetch metadata', () => {
  const url = 'https://app.revlet.me/api/auth/mfa';
  for (const origin of ['https://mail.revlet.me', 'https://app.revlet.me.example.org', 'null']) {
    assert.equal(isSameOriginMfaRequest(new Request(url, {
      method: 'DELETE', headers: { origin, 'sec-fetch-site': 'same-origin' },
    })), false);
  }
  assert.equal(isSameOriginMfaRequest(new Request(url, {
    method: 'DELETE', headers: { 'sec-fetch-site': 'same-origin' },
  })), true);
});
