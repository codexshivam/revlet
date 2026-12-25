import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRequiredDnsRecords } from '../src/lib/email/domains';

const SAMPLE_PUBLIC_KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA' + 'A'.repeat(348);

test('buildRequiredDnsRecords verifies MX, BYODKIM, SPF, and DMARC when published cleanly', () => {
  const fullDkim = `v=DKIM1; k=rsa; p=${SAMPLE_PUBLIC_KEY}`;
  const records = buildRequiredDnsRecords(
    'example.com',
    { mode: 'byodkim', selector: 'revlet', publicKey: SAMPLE_PUBLIC_KEY, tokens: [] },
    [
      { type: 'MX', name: 'example.com', content: 'mx.revlet.me.', priority: 10 },
      { type: 'TXT', name: 'revlet._domainkey.example.com', content: fullDkim },
      { type: 'TXT', name: 'example.com', content: 'v=spf1 include:_spf.mx.revlet.me ~all' },
      { type: 'TXT', name: '_dmarc.example.com', content: 'v=DMARC1; p=quarantine; pct=100;' },
    ]
  );

  assert.equal(records.length, 4);
  assert.deepEqual(
    records.map((r) => [r.id, r.verified, r.required]),
    [
      ['mx-primary', true, true],
      ['txt-dkim-1', true, true],
      ['txt-spf', true, false],
      ['txt-dmarc', true, false],
    ]
  );
  assert.equal(records.find((r) => r.id === 'txt-spf')?.content, 'v=spf1 include:_spf.mx.revlet.me ~all');
});

test('buildRequiredDnsRecords detects 255-character DKIM truncation and flags conflicting MX', () => {
  const fullDkim = `v=DKIM1; k=rsa; p=${SAMPLE_PUBLIC_KEY}`;
  const truncatedDkim = fullDkim.slice(0, 255);
  const records = buildRequiredDnsRecords(
    'ksagroup.com.np',
    { mode: 'byodkim', selector: 'revlet', publicKey: SAMPLE_PUBLIC_KEY, tokens: [] },
    [
      { type: 'MX', name: 'ksagroup.com.np', content: 'mx.revlet.me', priority: 10 },
      { type: 'MX', name: 'ksagroup.com.np', content: 'ksagroup.com.np', priority: 0 },
      { type: 'TXT', name: 'revlet._domainkey.ksagroup.com.np', content: truncatedDkim },
      { type: 'TXT', name: 'ksagroup.com.np', content: 'v=spf1 ip4:85.187.128.25 include:spf.supercp.com +a +mx ~all' },
      { type: 'TXT', name: '_dmarc.ksagroup.com.np', content: 'v=spf1 +a +mx include:spf.supercp.com ~all' },
    ]
  );

  const mx = records.find((r) => r.id === 'mx-primary');
  const dkim = records.find((r) => r.id === 'txt-dkim-1');
  const spf = records.find((r) => r.id === 'txt-spf');
  const dmarc = records.find((r) => r.id === 'txt-dmarc');

  assert.equal(mx?.verified, false);
  assert.match(mx?.note || '', /Remove conflicting MX record\(s\) \(ksagroup\.com\.np\)/);
  assert.equal(dkim?.verified, false);
  assert.match(dkim?.note || '', /truncated at 255 of 410 characters/);
  assert.equal(spf?.verified, false);
  assert.equal(dmarc?.verified, false);
});

test('buildRequiredDnsRecords tolerates wildcard non-DKIM TXT records alongside valid DKIM', () => {
  const fullDkim = `v=DKIM1; k=rsa; p=${SAMPLE_PUBLIC_KEY}`;
  const records = buildRequiredDnsRecords(
    'ksagroup.com.np',
    { mode: 'byodkim', selector: 'revlet', publicKey: SAMPLE_PUBLIC_KEY, tokens: [] },
    [
      { type: 'MX', name: 'ksagroup.com.np', content: 'mx.revlet.me', priority: 10 },
      { type: 'TXT', name: 'revlet._domainkey.ksagroup.com.np', content: 'v=spf1 +a +mx ~all' },
      { type: 'TXT', name: 'revlet._domainkey.ksagroup.com.np', content: fullDkim },
    ]
  );

  assert.equal(records.find((r) => r.id === 'mx-primary')?.verified, true);
  assert.equal(records.find((r) => r.id === 'txt-dkim-1')?.verified, true);
  assert.equal(records.find((r) => r.id === 'txt-dkim-1')?.note, undefined);
});
