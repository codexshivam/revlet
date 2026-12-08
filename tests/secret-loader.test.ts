import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { loadRuntimeSecret, readRuntimeSecret } from '../src/lib/security/secret-loader';

test('configured secrets use both AWS stages, coalesce retrieval, and refresh after ten minutes', async (t) => {
  const env = process.env as Record<string, string | undefined>;
  const prior = [env.NODE_ENV, env.MFA_SIGNING_SECRET_ARN] as const;
  env.NODE_ENV = 'production';
  env.MFA_SIGNING_SECRET_ARN = 'arn:aws:secretsmanager:ap-south-1:123456789012:secret:unit-test-abcdef';
  t.after(() => {
    if (prior[0] === undefined) delete env.NODE_ENV; else env.NODE_ENV = prior[0];
    if (prior[1] === undefined) delete env.MFA_SIGNING_SECRET_ARN; else env.MFA_SIGNING_SECRET_ARN = prior[1];
  });
  const time = t.mock.method(Date, 'now', () => 0);
  const send = t.mock.method(SecretsManagerClient.prototype, 'send', async (command: GetSecretValueCommand) => {
    const stage = command.input.VersionStage;
    return { SecretString: stage === 'AWSCURRENT' ? 'A'.repeat(32) : 'B'.repeat(32), VersionId: stage };
  });

  assert.throws(() => readRuntimeSecret('MFA_SIGNING_SECRET'), /has not been loaded/);
  const [first, second] = await Promise.all([loadRuntimeSecret('MFA_SIGNING_SECRET'), loadRuntimeSecret('MFA_SIGNING_SECRET')]);
  assert.deepEqual(first, { current: 'A'.repeat(32), previous: 'B'.repeat(32), versionId: 'AWSCURRENT' });
  assert.deepEqual(second, first);
  assert.equal(send.mock.callCount(), 2);
  time.mock.mockImplementation(() => 600_001);
  await loadRuntimeSecret('MFA_SIGNING_SECRET');
  assert.equal(send.mock.callCount(), 4);
});
