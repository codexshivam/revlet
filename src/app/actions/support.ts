'use server';

import { adminAuth, adminDb } from '@/firebase/admin';
import { sendRevletAlertEmail } from '@/lib/revlet-alerts';
import { resolveOrgPlanTier } from '@/lib/revenuecat-plans';
import { enforceRateLimit } from '@/lib/security/rate-limit';

export async function notifySupportTicketEvent(
  idToken: string,
  params: {
    ticketId: string;
    event: 'created' | 'reply';
    subject: string;
    category: string;
    orgId?: string;
    messagePreview?: string;
    recipientEmail?: string;
  }
): Promise<{ success: boolean }> {
  try {
    const decoded = await adminAuth.verifyIdToken(idToken, true);
    const callerEmail = (decoded.email || '').toLowerCase().trim();
    const supportInbox = (process.env.REVLET_SUPPORT_EMAIL || 'hello@revlet.me')
      .toLowerCase()
      .trim();

    let isProTier = false;
    let verifiedOrgLabel = 'Personal / Free';
    if (params.orgId) {
      const orgSnap = await adminDb.collection('organizations').doc(params.orgId).get().catch(() => null);
      if (orgSnap?.exists) {
        const orgData = orgSnap.data() || {};
        const isMember =
          orgData.ownerId === decoded.uid ||
          (Array.isArray(orgData.memberIds) && orgData.memberIds.includes(decoded.uid));
        if (isMember) {
          isProTier = resolveOrgPlanTier(orgData) === 'pro';
          verifiedOrgLabel = `${orgData.name || orgSnap.id} (${isProTier ? 'Pro Plan' : 'Standard Plan'})`;
        }
      }
    }

    if (params.event === 'created') {
      const rl = await enforceRateLimit({ key: decoded.uid, bucket: 'support_notify', limit: 10, windowSec: 60 });
      if (!rl.allowed) return { success: false };

      const ticketSnap = params.ticketId
        ? await adminDb.collection('supportTickets').doc(params.ticketId).get()
        : null;
      if (!ticketSnap?.exists || ticketSnap.data()?.ownerId !== decoded.uid) {
        return { success: false };
      }

      if (callerEmail) {
        await sendRevletAlertEmail({
          to: callerEmail,
          subject: `[Revlet Admin Center Support] Ticket Received: ${params.subject}`,
          title: isProTier ? 'Priority Support Ticket Created' : 'Support Ticket Created',
          subtitle: isProTier ? 'Revlet Admin Center · Priority Queue (< 4h SLA)' : 'Revlet Admin Center · Standard Support',
          summaryLines: [
            isProTier
              ? 'We have received your Pro Priority support request and routed it to our priority engineering queue.'
              : 'We have received your support request and our team will review it within 24–48 business hours.',
          ],
          details: [
            { label: 'Ticket ID', value: params.ticketId },
            { label: 'Plan Tier', value: isProTier ? 'Pro (Priority)' : 'Free (Standard)' },
            { label: 'Subject', value: params.subject },
            { label: 'Category', value: params.category },
            { label: 'Status', value: 'Open' },
          ],
          ctaUrl: 'https://app.revlet.me/support',
          ctaLabel: 'View Support Tickets',
        });
      }

      const reporterName =
        typeof decoded.name === 'string' && decoded.name.trim()
          ? decoded.name.trim()
          : callerEmail.split('@')[0] || 'User';
      const reportMessage = (params.messagePreview || '').trim();

      const reportSent = await sendRevletAlertEmail({
        to: supportInbox,
        from: 'Revlet Alerts <alerts@revlet.me>',
        senderBadge: 'alerts@revlet.me',
        subject: `${isProTier ? '[PRO PRIORITY] ' : '[Standard] '}Case ${params.ticketId}: ${params.subject}`,
        title: isProTier ? 'Pro Priority Support Report' : 'New Support Report Submitted',
        subtitle: `${verifiedOrgLabel} · ${reporterName} (${callerEmail || decoded.uid})`,
        summaryLines: [
          reportMessage || 'A user submitted a new support report.',
        ],
        details: [
          { label: 'Case ID', value: params.ticketId },
          { label: 'Priority', value: isProTier ? 'PRO PRIORITY (< 4h SLA)' : 'Standard (Free)' },
          { label: 'Organization', value: verifiedOrgLabel },
          { label: 'Subject', value: params.subject },
          { label: 'Category', value: params.category },
          { label: 'Reporter', value: `${reporterName} (${callerEmail || decoded.uid})` },
          { label: 'User UID', value: decoded.uid },
          { label: 'Portal', value: 'app.revlet.me/support' },
        ],
        ctaUrl: 'https://app.revlet.me/support',
        ctaLabel: 'Open Support Console',
      });
      if (!reportSent) {
        const safeTicketId = String(params.ticketId || '').replace(/[\r\n]/g, '');
        console.error('[support] Failed to send support report email to hello@revlet.me for case:', safeTicketId);
      }
      return { success: reportSent };
    }

    // Ticket reply event: only admins can notify the ticket owner, or the ticket owner can notify supportInbox
    const ticketSnap = params.ticketId
      ? await adminDb.collection('supportTickets').doc(params.ticketId).get()
      : null;
    const ticketData = ticketSnap?.exists ? ticketSnap.data() : null;
    const ticketOwnerUid = String(ticketData?.ownerId || ticketData?.userId || '');

    let targetEmail = '';
    if (decoded.admin === true) {
      if (ticketOwnerUid) {
        const ownerRecord = await adminAuth.getUser(ticketOwnerUid).catch(() => null);
        targetEmail = String(ownerRecord?.email || '').toLowerCase().trim();
      }
    } else if (ticketData && ticketOwnerUid === decoded.uid) {
      targetEmail = supportInbox;
    } else {
      return { success: false };
    }

    const storedSubject = String(ticketData?.subject || params.subject || 'Support Ticket');
    const storedCategory = String(ticketData?.category || params.category || 'General');

    if (targetEmail) {
      await sendRevletAlertEmail({
        to: targetEmail,
        subject: `[Revlet Support] New Reply on "${storedSubject}"`,
        title: 'Support Ticket Reply',
        subtitle: 'Revlet Help & Support',
        summaryLines: [
          params.messagePreview
            ? params.messagePreview.slice(0, 300)
            : 'There is a new reply on your support ticket.',
        ],
        details: [
          { label: 'Ticket ID', value: params.ticketId },
          { label: 'Subject', value: storedSubject },
          { label: 'Category', value: storedCategory },
        ],
        ctaUrl: 'https://app.revlet.me/support',
        ctaLabel: 'View Ticket Reply',
      });
    }

    return { success: true };
  } catch {
    return { success: false };
  }
}
