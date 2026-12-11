import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';
import { getPrivateMfaRef } from '@/lib/mfa-store';
import { sendRevletAccountEmail } from '@/lib/revlet-alerts';

export async function sendWelcomeEmail(input: {
  uid: string;
  to: string;
  displayName?: string;
  baseUrl: string;
}): Promise<'accepted' | 'already_sent' | 'in_progress' | 'failed'> {
  const ref = getPrivateMfaRef(input.uid);
  const claim = { id: crypto.randomUUID(), expiresAt: Date.now() + 120_000 };
  const outcome = await adminDb.runTransaction(async tx => {
    const state = (await tx.get(ref)).data();
    if (state?.welcomeEmailSentAt) return 'already_sent';
    if (Number(state?.welcomeEmailDispatch?.expiresAt) > Date.now()) return 'in_progress';
    tx.set(ref, { welcomeEmailDispatch: claim }, { merge: true });
    return 'claimed';
  });
  if (outcome !== 'claimed') return outcome;

  let sent = false;
  let messageId: string | undefined;
  try {
    const result = await sendRevletAccountEmail({
      to: input.to,
      subject: 'Welcome to Revlet',
      title: 'Welcome to Revlet',
      subtitle: 'Your Revlet administrative account is ready.',
      summaryLines: [
        input.displayName ? `Hi ${input.displayName.slice(0, 120)},` : 'Hello,',
        'Open the Admin Center to set up your domain, email accounts, and team access.',
      ],
      ctaLabel: 'Open Revlet Console',
      ctaUrl: `${input.baseUrl}/home`,
      securityNote: 'If you did not request a Revlet account, contact hello@revlet.me.',
    });
    sent = result.sent;
    messageId = result.messageId;
  } finally {
    await adminDb.runTransaction(async tx => {
      const state = (await tx.get(ref)).data();
      if (state?.welcomeEmailDispatch?.id !== claim.id) return;
      tx.set(ref, {
        welcomeEmailDispatch: FieldValue.delete(),
        ...(sent ? { welcomeEmailSentAt: Date.now() } : {}),
        ...(messageId ? { welcomeEmailMessageId: messageId } : {}),
      }, { merge: true });
    });
  }
  return sent ? 'accepted' : 'failed';
}
