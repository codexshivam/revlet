import { verifyMailInternalSecret } from '@/lib/security/mail-internal-auth';
import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { DeviceError, newDeviceSecret, updateDevices } from '@/lib/mail-app-passwords';

async function handle(req: NextRequest) {
  const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
  if (!await verifyMailInternalSecret(req)) return reply({ error: 'Unauthorized' }, 401);
  const q = req.nextUrl.searchParams;
  const org = q.get('orgId'), user = q.get('userId');
  const safe = /^[A-Za-z0-9_-]{1,128}$/;
  if (!org || !user || !safe.test(org) || !safe.test(user)) return reply({ error: 'Invalid mailbox' }, 400);
  try {
    if (req.method === 'POST') {
      const label = (await req.json().catch(() => null))?.label;
      if (typeof label !== 'string' || !label.trim() || label.length > 80) return reply({ error: 'Invalid device label' }, 400);
      const { secret, hash } = await newDeviceSecret();
      const state = await updateDevices(org, user, { create: { id: randomUUID(), label: label.trim(), hash, prefix: secret.slice(0,12) } });
      return reply({ ...state, secret }, 201);
    }
    if (req.method === 'DELETE') {
      const id = q.get('all') === '1' ? 'all' : q.get('id');
      if (!id || !safe.test(id) || (id === 'all' && q.get('all') !== '1')) return reply({ error: 'Invalid device' }, 400);
      return reply(await updateDevices(org, user, { revoke: id }));
    }
    return reply(await updateDevices(org, user, 'list'));
  } catch (error) {
    return error instanceof DeviceError ? reply({ error: error.message }, error.status) : reply({ error: 'Device service unavailable' }, 503);
  }
}
export { handle as GET, handle as POST, handle as DELETE };
