import { recordEvent } from '@/lib/mail-event-store';
import { verifyMailInternalSecret } from '@/lib/security/mail-internal-auth';
import { z } from 'zod';
import { evaluateOutboundGovernance } from '@/lib/mail-dlp-evaluator';

const addresses = z.array(z.string().email().max(320)).max(100);
const payload = z.object({
  channel: z.enum(['Webmail','Mobile','Scheduled','MCP','Agent','Mail API']).optional(),
  traceId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).optional(),
  orgId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/), actorUid: z.string().min(1).max(320),
  senderEmail: z.string().email(), recipients: addresses.min(1), to: addresses.optional(),
  cc: addresses.optional(), bcc: addresses.optional(), subject: z.string(), bodyText: z.string(), bodyHtml: z.string(),
  attachments: z.array(z.object({ name: z.string(), blobId:z.string().optional(),size:z.number().optional(),
    cid:z.string().optional(),disposition:z.enum(['inline','attachment']).optional(),type: z.string().optional(), filenameVerified: z.boolean().optional() })).optional(),
});

export async function POST(req: Request) {
  if (!await verifyMailInternalSecret(req)) return new Response(null, { status: 401 });
  const input = payload.safeParse(await req.json().catch(() => null));
  if (!input.success) return Response.json({ allowed: false, error: 'Invalid policy input' }, { status: 400 });
  try {
    const item = input.data;
    const result = await evaluateOutboundGovernance(item);
    if (!result.allowed && item.traceId) {
      const visible = new Set([...(item.to || []), ...(item.cc || [])]);
      await recordEvent(item.orgId, { traceId: item.traceId, eventId: result.policyUnavailable ? 'unavailable' : 'policy',
        channel: item.channel || 'Mail API', sender: item.senderEmail,
        recipients: item.recipients.filter(address => visible.has(address)), at: new Date().toISOString(),
        status: result.policyUnavailable ? 'Policy unavailable' : result.quarantined ? 'Quarantined' : 'Rejected' });
    }
    return Response.json(result);
  }
  catch { return Response.json({ allowed: false, policyUnavailable: true }, { status: 503 }); }
}
