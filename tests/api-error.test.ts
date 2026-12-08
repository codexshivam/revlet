import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppError, handleApiError, toSafeActionError } from '../src/lib/security/api-error';
import { formatLog, hashIdentifier } from '../src/lib/observability/logger';

test('unexpected action and API errors preserve the fallback and correlation ID', async (t) => {
  const output = t.mock.method(console, 'error', () => {});
  const failure = new Error('upstream credentials at organizations/private/document');
  const action = toSafeActionError(failure, 'Could not complete the action.');
  assert.equal(action.error, 'Could not complete the action.');
  const response = handleApiError(failure, { action: 'test', fallbackMessage: 'Service unavailable.', fallbackStatus: 503 });
  assert.equal(response.status, 503);
  const json = await response.json();
  assert.equal(json.error, 'Service unavailable.');
  assert.equal(json.requestId, response.headers.get('x-request-id'));
  assert.equal(JSON.parse(String(output.mock.calls[0].arguments[0])).requestId, action.requestId);
  assert.ok(!JSON.stringify([action, json, ...output.mock.calls.map(call => call.arguments)]).includes('organizations/private/document'));
});

test('trusted errors retain their public status and message', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const response = handleApiError(new AppError('DENIED', 403, 'Access denied.'), { action: 'test', fallbackMessage: 'Unexpected failure.' });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error, 'Access denied.');
});

test('logger emits one JSON line and redacts nested secrets and PII', () => {
  const line = formatLog('info', 'failure\nreported for name@example.com', {
    action: 'test', uid: 'user-id', orgId: 'org-id',
    details: { authorization: 'Bearer sample', nested: { password: 'sensitive-value' } },
  });
  assert.equal(line.split('\n').length, 1);
  assert.ok(!/name@example\.com|sensitive-value|user-id|org-id|Bearer sample/.test(line));
  const entry = JSON.parse(line);
  assert.equal(entry.uidHash, hashIdentifier('user-id'));
  assert.equal(entry.orgIdHash, hashIdentifier('org-id'));
  assert.equal(entry.details.nested.password, '[redacted]');
});
