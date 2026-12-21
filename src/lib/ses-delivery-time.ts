/** Prefer the outcome's own time, not the SNS notification time. SES mail.timestamp
 * is the message submission time and is valid for Send, not for delivery outcomes.
 */
export function sesDeliveryTime(kind: string, event: Record<string, unknown>, envelopeAt: unknown, now = Date.now()): string {
  const section = ({
    Send: 'mail', Delivery: 'delivery', DeliveryDelay: 'deliveryDelay',
    Bounce: 'bounce', Complaint: 'complaint', Reject: 'reject',
  } as Record<string, string | undefined>)[kind];
  const detail = section ? event[section] : undefined;
  const at = detail && typeof detail === 'object' && 'timestamp' in detail ? detail.timestamp : undefined;
  for (const candidate of [at, envelopeAt]) {
    if (typeof candidate !== 'string') continue;
    const parsed = Date.parse(candidate);
    if (Number.isFinite(parsed) && parsed <= now + 300_000) return new Date(parsed).toISOString();
  }
  return new Date(now).toISOString();
}
