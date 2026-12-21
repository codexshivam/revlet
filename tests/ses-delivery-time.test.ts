import test from 'node:test';
import assert from 'node:assert/strict';
import { sesDeliveryTime } from '../src/lib/ses-delivery-time';
import { projectTrace } from '../src/lib/mail-trace';

const d = (n: number) => `2026-12-01T12:${String(n).padStart(2, '0')}:00.000Z`;
const now = Date.parse(d(59));

test('out-of-order SNS callbacks use outcome time and maintain independent visible timelines', () => {
  const deliveryEvents = [
    { kind: 'Delivery', at: sesDeliveryTime('Delivery', { delivery: { timestamp: d(10) } }, d(12), now), indexes: [0] },
    { kind: 'Complaint', at: sesDeliveryTime('Complaint', { complaint: { timestamp: d(20) } }, d(40), now), indexes: [0] },
    { kind: 'Bounce', at: sesDeliveryTime('Bounce', { bounce: { timestamp: d(14) } }, d(44), now), indexes: [1] },
    { kind: 'DeliveryDelay', at: sesDeliveryTime('DeliveryDelay', { deliveryDelay: { timestamp: d(5) } }, d(48), now), indexes: [0] },
    { kind: 'Reject', at: sesDeliveryTime('Reject', { reject: { timestamp: d(16) } }, d(49), now), indexes: [1] },
  ];
  const emails = ['one@alpha.test', 'two@alpha.test'];
  const row = projectTrace('outbound', 'submission', {
    visibleRecipients: emails, recipients: [...emails, 'hidden@beta.test'], deliveryEvents,
  });
  assert.deepEqual(row.recipients.map(r => r.events.map(e => [e.at, e.label])), [
    [[d(5), 'Deferred'], [d(10), 'Accepted by remote server'], [d(20), 'Complaint received']],
    [[d(14), 'Bounced'], [d(16), 'Rejected']],
  ]);
  assert.doesNotMatch(JSON.stringify(row), /hidden@/);
});

test('missing or invalid outcome time falls back without borrowing send time', () => {
  const mail = { timestamp: d(0) };
  assert.equal(sesDeliveryTime('Send', { mail }, d(1), now), d(0));
  assert.equal(sesDeliveryTime('Reject', { mail, reject: { reason: 'fixture' } }, d(2), now), d(2));
  assert.equal(sesDeliveryTime('Delivery', { mail, delivery: { timestamp: 'bad' } }, d(3), now), d(3));
  assert.equal(sesDeliveryTime('Delivery', { mail, delivery: { timestamp: '2099-01-01T00:00:00Z' } }, d(3), now), d(3));
  assert.equal(sesDeliveryTime('Delivery', { mail }, undefined, now), d(59));
});
