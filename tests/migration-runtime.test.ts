import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

test('Amplify passes worker verification and certificate settings to server runtime', () => {
  const build = readFileSync('amplify.yml', 'utf8');
  const filter = build.match(/env \| grep -E '([^']+)'/);
  assert.ok(filter);
  const include = new RegExp(filter[1]);
  for (const name of ['MIGRATION_WORKER_HMAC_SECRET', 'MIGRATION_CERTIFICATE_SECRET',
    'MICROSOFT_ENTRA_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET',
    'REVLET_DELIVERY_EVENT_SECRET']) {
    assert.ok(include.test(name + '=test'), name);
  }
  assert.equal(include.test('MIGRATION_UNRELATED=test'), false);
});
