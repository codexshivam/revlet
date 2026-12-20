import { after } from 'next/server';
import { adminDb } from '@/firebase/admin';
import { indexEvent, type MailEvent } from './mail-events';

export async function storeEvent(orgId: string, input: MailEvent) {
  const { key, data } = indexEvent(input);
  const ref = adminDb.collection('organizations').doc(orgId).collection('mailDeliveryEvents').doc(key);
  try { await ref.create(data); }
  catch (error) {
    if ((error as {code?:number}).code !== 6) throw error;
  }
}

// Telemetry errors must never convert a completed send into a client retry.
export async function recordEvent(orgId: string, input: MailEvent) {
  const write = async () => {
    try { await storeEvent(orgId, input); }
    catch { console.warn('Delivery event unavailable', { channel: input.channel, status: input.status }); }
  };
  try { after(write); }
  catch { await write(); }
}
