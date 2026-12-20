import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesScheduledRetry } from '../src/lib/email/scheduled-retry';

test('only acknowledge an unchanged, pending scheduled delivery', () => {
  const request = {
    fromEmail: 'team@example.test', fromName: 'Team', sendAt: '2030-05-01T14:00:00Z',
    inReplyTo: ['original'], references: ['root'], status: 'scheduled', payloadHash: 'same',
  };
  assert.ok(matchesScheduledRetry(request, { ...request, draftId: 'autosaved' }, 'same'));
  assert.equal(matchesScheduledRetry(request, request, 'changed'), false);
  for (const change of [
    { fromEmail: 'other@example.test' }, { fromName: 'Other' }, { sendAt: '2030-06-01T14:00:00Z' },
    { references: [] }, { inReplyTo: [] }, { mcpTokenHash: 'different' },
    { status: 'sent' }, { status: 'failed' }, { deliveryState: 'unknown' }, { payloadHash: undefined },
  ]) {
    assert.equal(matchesScheduledRetry({ ...request, ...change }, request, 'same'), false, JSON.stringify(change));
  }
});
