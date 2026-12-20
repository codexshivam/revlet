import { adminDb } from '@/firebase/admin';
import { matchesBearer } from '@/lib/mail-app-passwords';
import { storeEvent } from '@/lib/mail-event-store';
import { eventSchema, retentionMs } from '@/lib/mail-events';
import { validDocumentId } from '@/lib/migrations/access';

// One visible envelope recipient per request. Only the trusted final delivery
// adapter may attest to a mailbox write. Never accept a tenant ID from a caller.
export async function POST(req: Request) {
  if (!matchesBearer(req.headers.get('authorization'), process.env.REVLET_DELIVERY_EVENT_SECRET))
    return new Response(null, { status: 401 });
  const raw = await req.text();
  if (Buffer.byteLength(raw) > 8192) return new Response(null, {status:413});
  let data;
  try { data = eventSchema.parse(JSON.parse(raw)); }
  catch { return new Response(null, {status:400}); }
  const when = Date.parse(data.at);
  if (!['MX','Internal'].includes(data.channel) || data.recipients.length !== 1 ||
      !['Delivered locally','Rejected','Deferred','Quarantined','Failed','Scan passed'].includes(data.status) ||
      when <= Date.now() - retentionMs || when > Date.now() + 300000) return new Response(null, { status: 400 });
  const domain = data.recipients[0].split('@')[1];
  try {
    const binding = await adminDb.collection('mailDomainBindings').doc(domain).get();
    const orgId = binding.get('orgId');
    if (!validDocumentId(orgId)) return new Response(null, { status: 404 });
    const org = await adminDb.collection('organizations').doc(orgId).get();
    if (org.get('mailServiceActive') !== true || String(org.get('domain')).toLowerCase() !== domain ||
        String(org.get('status')).toLowerCase() === 'suspended' ||
        binding.get('createdAt')?.toMillis?.() > when) return new Response(null, {status:409});
    await storeEvent(orgId, data);
    return new Response(null, {status:204});
  } catch { return new Response(null, {status:503}); }
}
