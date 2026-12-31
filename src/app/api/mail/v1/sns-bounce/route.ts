import { recordEvent } from '@/lib/mail-event-store';
import { loadRuntimeSecret } from '@/lib/security/secret-loader';
import { log } from '@/lib/observability/logger';
import { readSesSubmissionMarker } from '@/lib/ses-submission';
import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';
import {
  resolveOrganizationOwnerEmail,
  sendRevletAlertEmail,
  sendRevletMailerDaemonEmail,
} from '@/lib/revlet-alerts';
import { cache } from '@/lib/cache/upstash';
import { isSandboxAgentEmail } from '@/lib/agent-inboxes-policy';
import { recordAgentReputationEvent } from '@/lib/email/agents';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MAX_SNS_BYTES = 512 * 1024;
const SAFE_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const AWS_SNS_HOSTS = new Map<string, string>([
  ['sns.us-east-1.amazonaws.com', 'https://sns.us-east-1.amazonaws.com'],
  ['sns.us-east-2.amazonaws.com', 'https://sns.us-east-2.amazonaws.com'],
  ['sns.us-west-1.amazonaws.com', 'https://sns.us-west-1.amazonaws.com'],
  ['sns.us-west-2.amazonaws.com', 'https://sns.us-west-2.amazonaws.com'],
  ['sns.af-south-1.amazonaws.com', 'https://sns.af-south-1.amazonaws.com'],
  ['sns.ap-east-1.amazonaws.com', 'https://sns.ap-east-1.amazonaws.com'],
  ['sns.ap-south-1.amazonaws.com', 'https://sns.ap-south-1.amazonaws.com'],
  ['sns.ap-south-2.amazonaws.com', 'https://sns.ap-south-2.amazonaws.com'],
  ['sns.ap-southeast-1.amazonaws.com', 'https://sns.ap-southeast-1.amazonaws.com'],
  ['sns.ap-southeast-2.amazonaws.com', 'https://sns.ap-southeast-2.amazonaws.com'],
  ['sns.ap-southeast-3.amazonaws.com', 'https://sns.ap-southeast-3.amazonaws.com'],
  ['sns.ap-northeast-1.amazonaws.com', 'https://sns.ap-northeast-1.amazonaws.com'],
  ['sns.ap-northeast-2.amazonaws.com', 'https://sns.ap-northeast-2.amazonaws.com'],
  ['sns.ap-northeast-3.amazonaws.com', 'https://sns.ap-northeast-3.amazonaws.com'],
  ['sns.ca-central-1.amazonaws.com', 'https://sns.ca-central-1.amazonaws.com'],
  ['sns.eu-central-1.amazonaws.com', 'https://sns.eu-central-1.amazonaws.com'],
  ['sns.eu-central-2.amazonaws.com', 'https://sns.eu-central-2.amazonaws.com'],
  ['sns.eu-west-1.amazonaws.com', 'https://sns.eu-west-1.amazonaws.com'],
  ['sns.eu-west-2.amazonaws.com', 'https://sns.eu-west-2.amazonaws.com'],
  ['sns.eu-west-3.amazonaws.com', 'https://sns.eu-west-3.amazonaws.com'],
  ['sns.eu-south-1.amazonaws.com', 'https://sns.eu-south-1.amazonaws.com'],
  ['sns.eu-north-1.amazonaws.com', 'https://sns.eu-north-1.amazonaws.com'],
  ['sns.me-south-1.amazonaws.com', 'https://sns.me-south-1.amazonaws.com'],
  ['sns.me-central-1.amazonaws.com', 'https://sns.me-central-1.amazonaws.com'],
  ['sns.sa-east-1.amazonaws.com', 'https://sns.sa-east-1.amazonaws.com'],
]);

function resolveSafeSnsUrl(rawUrl: string, requirePem: boolean): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.port && parsed.port !== '443') return null;
    const safeOrigin = AWS_SNS_HOSTS.get(parsed.hostname.toLowerCase());
    if (!safeOrigin) return null;

    if (requirePem) {
      // Strictly allow only top-level .pem certificate filenames on official SNS regional hosts
      const match = /^\/([A-Za-z0-9._-]+\.pem)$/.exec(parsed.pathname);
      if (!match || match[1].includes('..')) return null;
      return `${safeOrigin}/${encodeURIComponent(match[1])}`;
    }

    // Strictly reconstruct SubscribeURL from validated query parameters only
    const action = parsed.searchParams.get('Action');
    const topicArn = parsed.searchParams.get('TopicArn');
    const token = parsed.searchParams.get('Token');
    if (action !== 'ConfirmSubscription' || !topicArn || !token) return null;
    if (!/^arn:aws:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]+$/.test(topicArn)) return null;
    if (!/^[A-Za-z0-9+/=_-]+$/.test(token)) return null;
    const params = new URLSearchParams({
      Action: 'ConfirmSubscription',
      TopicArn: topicArn,
      Token: token,
    });
    return `${safeOrigin}/?${params.toString()}`;
  } catch {
    return null;
  }
}

function buildSnsStringToSign(msg: Record<string, any>): string {
  const type = msg.Type;
  const fields =
    type === 'Notification'
      ? msg.Subject
        ? ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type']
        : ['Message', 'MessageId', 'Timestamp', 'TopicArn', 'Type']
      : ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];

  let canonical = '';
  for (const field of fields) {
    if (typeof msg[field] === 'string') {
      canonical += `${field}\n${msg[field]}\n`;
    }
  }
  return canonical;
}

async function verifyAwsSnsSignature(msg: Record<string, any>): Promise<boolean> {
  if (
    !msg ||
    typeof msg.Type !== 'string' ||
    typeof msg.Signature !== 'string' ||
    typeof msg.SigningCertURL !== 'string'
  ) {
    return false;
  }

  const safeCertUrl = resolveSafeSnsUrl(msg.SigningCertURL, true);
  if (!safeCertUrl) {
    return false;
  }

  const sigVersion = String(msg.SignatureVersion || '1');
  if (sigVersion !== '1' && sigVersion !== '2') {
    return false;
  }

  let pem = (await cache.get(`sns:cert:${safeCertUrl}`)) as string | null;
  if (!pem) {
    const certRes = await fetch(safeCertUrl, {
      method: 'GET',
      cache: 'force-cache',
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    if (!certRes.ok) return false;
    pem = await certRes.text();
    if (!pem.includes('BEGIN CERTIFICATE')) return false;
    await cache.set(`sns:cert:${safeCertUrl}`, pem, { ex: 86400 }); // 24h TTL
  }

  const algorithm = sigVersion === '2' ? 'RSA-SHA256' : 'RSA-SHA1';
  const verifier = crypto.createVerify(algorithm);
  verifier.update(buildSnsStringToSign(msg), 'utf8');
  return verifier.verify(pem, msg.Signature, 'base64');
}

/**
 * POST /api/mail/v1/sns-bounce
 * AWS SNS Bounce & Complaint Webhook Receiver.
 * Verifies AWS SNS cryptographic signatures, confirms SNS subscriptions, and tracks domain-level
 * bounce/complaint rates, auto-pausing outbound mail (`mailOutboundPaused = true`) if bounce rate exceeds 5.0%.
 */
export async function POST(req: NextRequest) {
  try {
    if (!req.body || Number(req.headers.get('content-length')) > MAX_SNS_BYTES) {
      return NextResponse.json({ ok: false, error: 'Missing or oversized SNS message.' }, { status: req.body ? 413 : 400 });
    }
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        length += chunk.value.byteLength;
        if (length > MAX_SNS_BYTES) {
          await reader.cancel().catch(() => {});
          return NextResponse.json({ ok: false, error: 'SNS message is too large.' }, { status: 413 });
        }
        chunks.push(chunk.value);
      }
    } finally {
      reader.releaseLock();
    }

    let body: Record<string, any>;
    try {
      body = JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
    } catch {
      return NextResponse.json({ ok: false, error: 'Invalid JSON payload' }, { status: 400 });
    }
    if (!body || !['Notification', 'SubscriptionConfirmation', 'UnsubscribeConfirmation'].includes(body.Type)) {
      return NextResponse.json({ ok: false, error: 'Invalid SNS message type.' }, { status: 400 });
    }

    // Enforce strict TopicArn allowlist (fail closed if unconfigured or mismatched)
    const allowedTopics = (
      process.env.REVLET_AWS_SNS_BOUNCE_TOPIC_ARNS ||
      process.env.AWS_SNS_BOUNCE_TOPIC_ARNS ||
      ''
    )
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const incomingTopicArn = typeof body.TopicArn === 'string' ? body.TopicArn.trim() : '';
    if (allowedTopics.length === 0 || !incomingTopicArn || !allowedTopics.includes(incomingTopicArn)) {
      return NextResponse.json({ ok: false, error: 'Forbidden: Untrusted or unconfigured SNS TopicArn' }, { status: 403 });
    }

    if (!(await verifyAwsSnsSignature(body))) {
      return NextResponse.json({ ok: false, error: 'Invalid or missing AWS SNS signature' }, { status: 403 });
    }

    // 1. Handle AWS SNS SubscriptionConfirmation automatically (strictly allowlisted SNS regional host)
    if (body.Type === 'SubscriptionConfirmation' && typeof body.SubscribeURL === 'string') {
      const safeSubUrl = resolveSafeSnsUrl(body.SubscribeURL, false);
      if (!safeSubUrl || new URL(safeSubUrl).searchParams.get('TopicArn') !== incomingTopicArn) {
        return NextResponse.json({ ok: false, error: 'Invalid SubscribeURL' }, { status: 400 });
      }
      const subRes = await fetch(safeSubUrl, {
        method: 'GET',
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
      });
      if (!subRes.ok) {
        return NextResponse.json({ ok: false, error: 'Failed to confirm SNS subscription' }, { status: 502 });
      }
      return NextResponse.json({ ok: true, confirmed: true });
    }

    if (body.Type !== 'Notification') return NextResponse.json({ ok: true, ignored: true });
    const messageId = typeof body.MessageId === 'string' ? body.MessageId.trim() : '';
    if (!messageId) return NextResponse.json({ ok: false, error: 'Missing SNS MessageId' }, { status: 400 });

    let sesEvent: Record<string, any>;
    try {
      sesEvent = JSON.parse(body.Message);
    } catch {
      return NextResponse.json({ ok: false, error: 'Invalid SNS Message JSON' }, { status: 400 });
    }
    const notificationType = sesEvent?.notificationType || sesEvent?.eventType;
    if (!['Bounce', 'Complaint', 'Delivery', 'DeliveryDelay', 'Reject', 'Send'].includes(notificationType)) {
      return NextResponse.json({ ok: true, ignored: true });
    }

    const source = sesEvent.mail?.source || sesEvent.fromEmail;
    const sourceEmail = typeof source === 'string' ? source.toLowerCase().trim() : '';
    const sourceDomain = sourceEmail.split('@')[1] || '';
    const sourceArn = typeof sesEvent.mail?.sourceArn === 'string'
      ? /^(?:arn:aws:ses:[a-z0-9-]+:\d{12}:identity\/)(?:[^@/]+@)?([a-z0-9.-]+)$/i.exec(sesEvent.mail.sourceArn)?.[1]?.toLowerCase()
      : undefined;
    const submissionHeader = Array.isArray(sesEvent.mail?.headers)
      ? sesEvent.mail.headers.find((header: { name?: string }) => header.name?.toLowerCase() === 'x-revlet-submission')?.value
      : undefined;
    const secret = (await loadRuntimeSecret('REVLET_MAIL_INTERNAL_SECRET')).current || '';
    const marker = readSesSubmissionMarker(submissionHeader, secret);
    let orgRef: FirebaseFirestore.DocumentReference | null = marker
      ? adminDb.collection('organizations').doc(marker.orgId) : null;
    let legacyMarker = null;
    if (!orgRef) {
      for (const domain of new Set([sourceDomain, sourceArn])) {
        if (!domain || domain.length > 253 || !SAFE_DOMAIN_RE.test(domain)) continue;
        const binding = await adminDb.collection('mailDomainBindings').doc(domain).get();
        let candidate: FirebaseFirestore.DocumentReference | undefined;
        const boundOrg = binding.data()?.orgId;
        if (typeof boundOrg === 'string') candidate = adminDb.collection('organizations').doc(boundOrg);
        else {
          const orgs = await adminDb.collection('organizations').where('domain', '==', domain)
            .where('mailServiceActive', '==', true).limit(2).get();
          if (orgs.size === 1) candidate = orgs.docs[0].ref;
        }
        if (!candidate) continue;
        orgRef ||= candidate;
        legacyMarker = readSesSubmissionMarker(submissionHeader, secret, candidate.id);
        if (legacyMarker) {
          orgRef = candidate;
          break;
        }
      }
    }
    if (!orgRef) return NextResponse.json({ ok: true, skipped: 'Domain not registered' });
    const authenticated = marker || legacyMarker;
    const submissionRef = authenticated ? orgRef.collection('mailQuotaSubmissions').doc(authenticated.submissionId) : null;

    const isBounce = notificationType === 'Bounce';
    const isComplaint = notificationType === 'Complaint';
    const isPermanentBounce = isBounce && sesEvent.bounce?.bounceType === 'Permanent';
    const addresses = (values: unknown): string[] => Array.isArray(values)
      ? Array.from(new Set(values.map((item) =>
          (typeof item === 'string' ? item : String(item?.emailAddress || '')).toLowerCase().trim()
        ).filter((email) => email.includes('@') && email.length <= 320))).slice(0, 100)
      : [];
    const affected = addresses(
      isBounce ? sesEvent.bounce?.bouncedRecipients :
      isComplaint ? sesEvent.complaint?.complainedRecipients :
      notificationType === 'Delivery' ? sesEvent.delivery?.recipients :
      notificationType === 'DeliveryDelay' ? sesEvent.deliveryDelay?.delayedRecipients :
      sesEvent.mail?.destination
    );
    const providerDestinations = new Set(addresses(sesEvent.mail?.destination));
    const statsBounce = isPermanentBounce && !['Suppressed', 'OnAccountSuppressionList', 'OnTenantSuppressionList', 'UnsubscribedRecipient', 'EmailValidationSuppressed'].includes(sesEvent.bounce?.bounceSubType);
    const statsComplaint = isComplaint && sesEvent.complaint?.complaintFeedbackType !== 'not-spam' &&
      !['OnAccountSuppressionList', 'OnTenantSuppressionList'].includes(sesEvent.complaint?.complaintSubType);
    const eventTimestamp = Date.parse(String(sesEvent.mail?.timestamp || ''));
    const feedbackId = isBounce ? sesEvent.bounce?.feedbackId : isComplaint ? sesEvent.complaint?.feedbackId : null;
    const providerId = typeof sesEvent.mail?.messageId === 'string' ? sesEvent.mail.messageId : null;
    const providerKey = typeof feedbackId === 'string' && feedbackId
      ? [notificationType, feedbackId]
      : providerId ? [notificationType, providerId, [...affected].sort(),
          notificationType === 'DeliveryDelay' ? sesEvent.deliveryDelay?.timestamp || '' : '']
      : null;
    const processed = orgRef.collection('snsProcessedEvents');
    const envelopeRef = processed.doc(crypto.createHash('sha256').update(messageId).digest('hex'));
    const providerRef = providerKey ? processed.doc(crypto.createHash('sha256').update(JSON.stringify(providerKey)).digest('hex')) : null;

    const result = await adminDb.runTransaction(async (tx) => {
      const envelope = await tx.get(envelopeRef);
      if (envelope.exists || providerRef && (await tx.get(providerRef)).exists) {
        return { duplicate: true as const };
      }
      const snap = await tx.get(orgRef);
      const d = snap.data();
      const submission = submissionRef ? (await tx.get(submissionRef)).data() : undefined;
      if (!d || marker && !submission) return { skipped: true as const };
      const domain = String(d.mailDomain || d.domain || sourceDomain);
      const recordedRecipients = Array.isArray(submission?.recipients) ? new Set(submission.recipients) : null;
      const expansion: Record<string, string[]> = submission?.groupRecipients || {};
      const expandedMembers = new Set(Object.values(expansion).flat());
      const relevantRecipients = recordedRecipients ? affected.filter(email => recordedRecipients.has(email) ||
        (expandedMembers.has(email) && providerDestinations.has(email))) : affected;
      const groupNotices = Object.entries(expansion).flatMap(([group, members]) =>
        members.some(member => !recordedRecipients?.has(member) && relevantRecipients.includes(member)) ? [group] : []);
      const noticeRecipients = [...new Set([
        ...relevantRecipients.filter(email => !recordedRecipients || recordedRecipients.has(email)),
        ...groupNotices,
      ])];
      const currentMonthKey = new Date().toISOString().slice(0, 7);
      const sameMonth = d.mailBounceBucket === currentMonthKey;
      const inCurrentCohort = Number.isFinite(eventTimestamp) &&
        new Date(eventTimestamp).toISOString().slice(0, 7) === currentMonthKey;
      const hasStats = inCurrentCohort && relevantRecipients.length > 0 && (statsBounce || statsComplaint);
      const bounces = (sameMonth ? d.mailBounceCount ?? 0 : 0) + (hasStats && statsBounce ? relevantRecipients.length : 0);
      const complaints = (sameMonth ? d.mailComplaintCount ?? 0 : 0) + (hasStats && statsComplaint ? 1 : 0);
      const sentBaseline = Math.max(20, d.mailMonthlyBucket === currentMonthKey ? d.mailMonthlySent ?? 0 : 0);
      const bounceRate = Number(((bounces / sentBaseline) * 100).toFixed(2));
      const complaintRate = Number(((complaints / sentBaseline) * 100).toFixed(2));
      const isAgentTraffic = submission?.channel === 'Agent' || isSandboxAgentEmail(sourceEmail);
      const shouldAutoPause =
        !isAgentTraffic &&
        hasStats &&
        ((bounces >= 5 && bounceRate > 5.0) || (complaints >= 2 && complaintRate > 0.1));
      const wasAlreadyPaused = Boolean(d.mailOutboundPaused);
      if (shouldAutoPause && !wasAlreadyPaused) {
        tx.create(orgRef.collection('mailSecurityEvents').doc(),{category:'Outbound mail paused',status:'Open',
          actorEmail:d.domain||'Mail system',createdAt:new Date().toISOString(),expireAt:Timestamp.fromMillis(Date.now()+30*86400000)});
      }
      if (hasStats) {
        tx.update(orgRef, {
          mailBounceCount: bounces, mailComplaintCount: complaints, mailBounceBucket: currentMonthKey,
          mailBounceRate: bounceRate, mailComplaintRate: complaintRate,
          ...(shouldAutoPause ? { mailOutboundPaused: true,mailProtectionRevision:Number(d.mailProtectionRevision||0)+1 } : {}),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }

      if (submissionRef && submission && relevantRecipients.length && Array.isArray(submission.visibleRecipients)) {
        const visible = noticeRecipients.filter(address => submission.visibleRecipients.includes(address));
        if (visible.length) {
          const received = Date.parse(body.Timestamp);
          const history = Array.isArray(submission.deliveryEvents) ? submission.deliveryEvents : [];
          // Keep only recipient indexes and bound growth on repeated delays.
          tx.update(submissionRef, { deliveryEvents: [...history.slice(-99), {
            at: new Date(Number.isFinite(received) ? received : Date.now()).toISOString(),
            kind: notificationType,
            indexes: visible.map(address => submission.visibleRecipients.indexOf(address)),
          }] });
        }
      }
      if (submissionRef && submission && relevantRecipients.length && Array.isArray(submission.recipients) && !isComplaint) {
        const eventRecipients = new Set(relevantRecipients);
        const old = new Map<string, any>(
          Array.isArray(submission.recipientStatus) ? submission.recipientStatus.map((entry: any) => [entry.email, entry]) : [],
        );
        const state = notificationType === 'Delivery' ? 'delivered'
          : isBounce || notificationType === 'Reject' ? 'failed' : 'queued';
        const previousMembers = new Map<string, string>(Object.entries(submission.expandedRecipientStatus || {}));
        for (const email of eventRecipients) {
          if (!expandedMembers.has(email) || !providerDestinations.has(email)) continue;
          const previous = previousMembers.get(email);
          if (state === 'failed' || !previous || (state === 'delivered' && previous === 'queued')) {
            previousMembers.set(email, state);
          }
        }
        const update = submission.recipients.map((email: string) => {
          const current = old.get(email) || { email, state: 'queued' };
          const members = expansion[email];
          if (members?.some(member => previousMembers.has(member))) {
            if (!members.some(member => eventRecipients.has(member) && providerDestinations.has(member))) return current;
            const states = members.map(member => previousMembers.get(member) || 'queued');
            const groupState = states.every(member => member === 'failed') ? 'failed'
              : states.some(member => member === 'failed') ? 'partial'
              : states.every(member => member === 'delivered') ? 'delivered' : 'queued';
            return { email, state: groupState, providerEvent: notificationType };
          }
          if (!eventRecipients.has(email) || (state === 'queued' && current.state !== 'queued') ||
              (state === 'delivered' && current.state === 'failed' && current.providerEvent)) return current;
          return { email, state, providerEvent: notificationType };
        });
        const failedRecipients = update.filter((entry: any) => entry.state === 'failed');
        const deliveryState = failedRecipients.length === update.length ? 'failed'
          : failedRecipients.length || update.some((entry: any) => entry.state === 'partial') ? 'partial'
          : update.every((entry: any) => entry.state === 'delivered') ? 'delivered' : 'queued';
        tx.update(submissionRef, {
          recipientStatus: update, failedRecipients, deliveryState,
          expandedRecipientStatus: Object.fromEntries(previousMembers),
          providerDeliveryUpdatedAt: new Date().toISOString(),
        });
      }

      const receipt = {
        messageId, notificationType, processedAt: FieldValue.serverTimestamp(),
        expireAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      };
      tx.set(envelopeRef, receipt);
      if (providerRef) tx.set(providerRef, receipt);

      return {
        duplicate: false as const,
        trace: submission && submissionRef ? { traceId: submissionRef.id,
          channel: submission.channel || 'Mail API', sender: submission.fromEmail,
          ...(submission.messageId ? {messageId: submission.messageId} : {}),
          recipients: noticeRecipients.filter(address => submission.visibleRecipients?.includes(address)) } : null,
        domain,
        bounces,
        complaints,
        bounceRate,
        complaintRate,
        autoPaused: shouldAutoPause,
        wasAlreadyPaused,
        orgData: d,
        noticeRecipients,
        hasExpandedNotice: groupNotices.length > 0,
        isAgentTraffic,
        agentStatsDelta: isAgentTraffic && hasStats ? { statsBounce, statsComplaint, recipientCount: relevantRecipients.length } : null,
      };
    });

    if (result.skipped) return NextResponse.json({ ok: true, skipped: 'Submission or organization no longer exists' });
    if (result.duplicate) {
      return NextResponse.json({ ok: true, deduplicated: true });
    }

    if (result.isAgentTraffic && result.agentStatsDelta) {
      await recordAgentReputationEvent({
        orgId: orgRef.id,
        sourceEmail,
        isPermanentBounce: result.agentStatsDelta.statsBounce,
        isComplaint: result.agentStatsDelta.statsComplaint,
        recipientCount: result.agentStatsDelta.recipientCount,
      }).catch(() => {});
    }

    if (result.trace?.recipients.length) {
      const statuses = { Delivery: 'Accepted by remote server', Send: 'Accepted for sending', Bounce: 'Bounced',
        Complaint: 'Complaint', Reject: 'Rejected', DeliveryDelay: 'Deferred' } as const;
      const smtp = String(sesEvent.delivery?.smtpResponse || '').match(/^[245]\d\d(?: [245]\.\d{1,3}\.\d{1,3})?/)?.[0];
      await recordEvent(orgRef.id, { ...result.trace, eventId: providerRef?.id || envelopeRef.id,
        at: body.Timestamp || new Date().toISOString(), status: statuses[notificationType as keyof typeof statuses],
        ...(providerId ? { providerId } : {}), ...(smtp ? { smtp } : {}) });
    }

    if (
      isPermanentBounce &&
      result.noticeRecipients.length > 0 &&
      sourceEmail &&
      sourceEmail !== 'mailer-daemon@revlet.me' &&
      !sourceEmail.startsWith('mailer-daemon@')
    ) {
      try {
        const diagnosticCode = result.hasExpandedNotice ? 'One or more group deliveries failed' :
          sesEvent.bounce?.bouncedRecipients?.[0]?.diagnosticCode ||
          sesEvent.bounce?.bounceSubType ||
          'Permanent delivery failure';

        await sendRevletMailerDaemonEmail({
          to: sourceEmail,
          subject: 'Delivery Status Notification (Failure)',
          title: 'Delivery Status Notification (Failure)',
          subtitle: 'Mail Delivery Subsystem · mailer-daemon@revlet.me',
          summaryLines: [
            'An error occurred while trying to deliver your message to the following recipient(s):',
            ...result.noticeRecipients,
          ],
          details: [
            { label: 'Reporting MTA', value: 'mx.revlet.me (mailer-daemon@revlet.me)' },
            { label: 'Bounce Type', value: String(sesEvent.bounce?.bounceType || 'Permanent') },
            { label: 'Diagnostic', value: String(diagnosticCode) },
          ],
        });
      } catch {
        // Non-blocking DSN notification
      }
    }

    if (result.autoPaused && !result.wasAlreadyPaused) {
      try {
        const ownerEmail = await resolveOrganizationOwnerEmail(result.orgData);
        if (ownerEmail) {
          const triggerReason =
            result.complaintRate > 0.1 && result.complaints >= 2
              ? `Complaint rate (${result.complaintRate}%) exceeded 0.1%`
              : `Hard bounce rate (${result.bounceRate}%) exceeded 5.0%`;

          await sendRevletAlertEmail({
            to: ownerEmail,
            subject: `[Revlet Alert] Outbound Mail Auto-Paused for ${result.domain}`,
            title: 'Outbound Mail Auto-Paused',
            subtitle: 'Deliverability & Abuse Protection',
            summaryLines: [
              `Outbound mail for ${result.domain} has been automatically paused to protect your domain reputation.`,
              'Review recent recipient lists and bounced addresses before resuming outbound mail in the Revlet Console.',
            ],
            details: [
              { label: 'Domain', value: result.domain },
              { label: 'Trigger', value: triggerReason },
              { label: 'Bounce Rate', value: `${result.bounceRate}% (${result.bounces} permanent)` },
              { label: 'Complaint Rate', value: `${result.complaintRate}% (${result.complaints} complaints)` },
            ],
            ctaUrl: 'https://app.revlet.me/services/email',
            ctaLabel: 'Review Email Service',
          });
        }
      } catch {
        // Non-blocking alert failure
      }
    }

    const { orgData: _orgData, wasAlreadyPaused: _wasAlreadyPaused, agentStatsDelta: _agentStatsDelta, ...publicResult } = result;
    return NextResponse.json({ ok: true, ...publicResult });
  } catch (err: any) {
    log('error', '[sns-bounce] Processing error:', { action: 'sns-bounce', error: err });
    return NextResponse.json(
      { ok: false, error: 'Failed to process SNS bounce webhook' },
      { status: 500 }
    );
  }
}
