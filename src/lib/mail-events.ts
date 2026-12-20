import { createHash } from 'node:crypto';
import { z } from 'zod';

import { channels, outcomes } from './mail-event-options';
const result = z.enum(['pass','fail','neutral','softfail','none','temperror','permerror','unknown']);
const address = z.string().trim().toLowerCase().email().max(320);
const id = z.string().max(254).regex(/^[A-Za-z0-9_.@+:-]+$/);
export const eventSchema = z.object({
  traceId: id, eventId: id, at: z.string().datetime(), sender: address.or(z.literal('<>')),
  recipients: z.array(address).max(100), channel: z.enum(channels), status: z.enum(outcomes),
  messageId: id.optional(), providerId: id.optional(), smtp: z.string().regex(/^[245]\d\d( [245]\.\d{1,3}\.\d{1,3})?$/).optional(),
  spf: result.optional(), dkim: result.optional(), dmarc: result.optional(),
  tls: z.enum(['TLSv1.2','TLSv1.3','none','unknown']).optional(),
  scan: z.enum(['clean','spam','malware','unavailable','unknown']).optional(),
  attempt: z.number().int().min(1).max(10000).optional(),
  ruleId: id.optional(), server: z.string().regex(/^[a-z0-9.-]{1,253}$/i).optional(),
}).strict();
export type MailEvent = z.infer<typeof eventSchema>;
export const retentionMs = 7 * 86400000;

export function indexEvent(input: unknown, now = Date.now()) {
  const { eventId, ...event } = eventSchema.parse(input);
  const time = Date.parse(event.at);
  if (time <= now - retentionMs || time > now + 300000) throw Error('Outside event window');
  event.at = new Date(time).toISOString();
  event.recipients = [...new Set(event.recipients)].sort();
  const key = createHash('sha256').update(JSON.stringify([event.channel,event.traceId,eventId,event.recipients])).digest('hex');
  const terms = [...new Set([event.traceId,event.messageId,event.providerId,event.sender,event.channel,event.status,
    ...event.recipients].filter((s): s is string => !!s).map(s => s.toLowerCase()))];
  return { key, data: { ...event, terms, expireAt: new Date(time + retentionMs) } };
}
