import { pathToFileURL } from 'node:url';
import { indexEvent, eventSchema } from '../src/lib/mail-events';

// Read one normalized event from a trusted spool. Never read entire SMTP messages.
export async function forwardDeliveryEvent(raw: string, secret: string, send = fetch) {
  if (!secret || Buffer.byteLength(raw) > 8192) throw Error('Missing configuration or oversized event');
  const event = eventSchema.parse(JSON.parse(raw));
  indexEvent(event);
  if (!['MX', 'Internal'].includes(event.channel) || event.recipients.length !== 1)
    throw Error('Expected one inbound or internal recipient');
  const response = await send('https://app.revlet.me/api/mail/v1/delivery-events', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
    body: JSON.stringify(event),
  });
  if (response.status !== 204) throw Error('Event not acknowledged');
}

async function main() {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 8192) throw Error('Event exceeds size limit');
    chunks.push(chunk);
  }
  await forwardDeliveryEvent(Buffer.concat(chunks).toString(), process.env.REVLET_DELIVERY_EVENT_SECRET?.trim() || '');
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  void main().catch(() => { console.error('Delivery event not acknowledged. Retain spool entry.'); process.exitCode = 1; });
