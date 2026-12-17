import { allowedDomains, permitsBatch, validDocumentId } from '../src/lib/migrations/access';
import assert from 'node:assert/strict';
import { isPrivateOrReservedIp, sanitizeHeaderString, validateSafeImapHost } from '../src/lib/migrations/ssrf-guard';
import { validateMigrationCsv } from '../src/lib/migrations/csv-parser';

async function run() {
  // 1. SSRF Guard IPv4 & IPv6 tests
  for (const blocked of [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.5.4',
    '192.168.1.10',
    '169.254.169.254',
    '0.0.0.0',
    '::1',
    '0:0:0:0:0:0:0:1',
    '0:0:0:0:0:ffff:7f00:1',
    '64:ff9b::a00:1',
    '2002:7f00:1::',
    'fc00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
  ]) {
    assert.equal(isPrivateOrReservedIp(blocked), true, `Expected ${blocked} to be blocked`);
  }

  for (const allowed of ['8.8.8.8', '1.1.1.1', '74.125.200.109', '2606:4700:4700::1111']) {
    assert.equal(isPrivateOrReservedIp(allowed), false, `Expected ${allowed} to be allowed`);
  }

  await assert.rejects(() => validateSafeImapHost('localhost', 993), /not allowed/i);
  await assert.rejects(() => validateSafeImapHost('metadata.google.internal', 993), /not allowed/i);
  await assert.rejects(() => validateSafeImapHost('imap.gmail.com', 22), /ports 993/i);
  assert.equal(sanitizeHeaderString('imap.zoho.com\r\nBcc:evil'), 'imap.zoho.comBcc:evil');

  // 2. CSV Parser & Validator tests
  const csv = [
    'source_email,target_email,source_password,wave',
    'alice@old.com,alice@acme.com,pass123,Wave 1',
    'bob@old.com,bob@other.com,pass456,Wave 1',
    'bad-email,alice@acme.com,,Wave 2',
  ].join('\n');

  const scope = allowedDomains({ mode: 'specific', domains: ['ACME.com'] });
  assert.equal(permitsBatch(scope, ['acme.com']), true);
  assert.equal(permitsBatch(scope, ['acme.com', 'other.com']), false);
  assert.equal(permitsBatch(allowedDomains({ mode: 'specific' }), ['acme.com']), false);
  assert.equal(permitsBatch(scope, []), false);
  assert.equal(validDocumentId('org/secret/key'), false);
  assert.equal(validateMigrationCsv(csv, { allowedTargetDomains: [] }).validRows, 0);

  const res = validateMigrationCsv(csv, {
    allowedTargetDomains: ['acme.com'],
    existingTargetEmails: new Set(['alice@acme.com']),
    requirePassword: true,
  });

  assert.equal(res.totalRows, 3);
  assert.equal(res.validRows, 1);
  assert.equal(res.invalidRows, 2);
  assert.equal(res.rows[0].valid, true);
  assert.equal(res.rows[1].valid, false); // other.com not in allowedTargetDomains
  assert.equal(res.rows[2].valid, false); // invalid email + duplicate target + missing password

  console.log('✓ All revlet migration unit tests passed.');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
