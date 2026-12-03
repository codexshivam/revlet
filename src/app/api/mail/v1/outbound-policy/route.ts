import { z } from 'zod';
import { matchesBearer } from '@/lib/mail-app-passwords';
import { evaluateOutboundGovernance } from '@/lib/mail-dlp-evaluator';

const addresses = z.array(z.string().email().max(320)).max(100);
const payload = z.object({
  orgId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/), actorUid: z.string().min(1).max(320),
  senderEmail: z.string().email(), recipients: addresses.min(1), to: addresses.optional(),
  cc: addresses.optional(), bcc: addresses.optional(), subject: z.string(), bodyText: z.string(), bodyHtml: z.string(),
  attachments: z.array(z.object({ name: z.string(), filenameVerified: z.boolean().optional() })).optional(),
});

export async function POST(req: Request) {
  if (!matchesBearer(req.headers.get('authorization'), process.env.REVLET_MAIL_INTERNAL_SECRET)) return new Response(null, { status: 401 });
  const input = payload.safeParse(await req.json().catch(() => null));
  if (!input.success) return Response.json({ allowed: false, error: 'Invalid policy input' }, { status: 400 });
  try { return Response.json(await evaluateOutboundGovernance(input.data)); }
  catch { return Response.json({ allowed: false, policyUnavailable: true }, { status: 503 }); }
}
