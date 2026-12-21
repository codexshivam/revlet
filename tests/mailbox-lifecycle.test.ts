import assert from 'node:assert/strict';
import test from 'node:test';
import { mailboxLifecyclePolicy } from '../src/lib/email/offboarding';

test('incomplete offboarding keeps the mailbox inactive and recoverable only as suspended', () => {
  assert.deepEqual(mailboxLifecyclePolicy(true), {
    canReactivate: false,
    canDelete: false,
    recoveryStatus: 'suspended',
  });
});

test('completed and ordinary mailbox lifecycles preserve existing recovery behavior', () => {
  for (const value of [false, undefined]) {
    assert.deepEqual(mailboxLifecyclePolicy(value), {
      canReactivate: true,
      canDelete: true,
      recoveryStatus: 'active',
    });
  }
});
