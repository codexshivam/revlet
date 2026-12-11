import { quotaCount, readMailQuota } from '@/lib/mail-quota-window';
import { isMailRouteAvailable, sharedInboxAccess } from '@/lib/email/shared-inbox-access';
import { emailDomain, isActiveAccountDomain, isMailAccountActive, resolveActiveMailAccount } from '@/lib/email/account-domains';
import { handleApiError } from '@/lib/security/api-error';
import { verifyMailInternalSecret } from '@/lib/security/mail-internal-auth';
import { MAX_SES_RECIPIENTS } from '@/lib/ses-submission';
import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';

function verifyInternalServiceSecret(req: NextRequest): Promise<boolean> {
  return verifyMailInternalSecret(req);
}

/**
 * POST /api/mail/v1/quota
 * Atomic Outbound Rate-Limiting & Alias Verification Proxy for AWS SES v2 Relay.
 * Enforces:
 *   1. Organization mailServiceActive check
 *   2. Sender envelope validation (primaryEmail or authorized alias of an active mailbox)
 *   3. Atomic daily (default 100/day) and monthly (default 1,000/month) outbound quota transaction
 *   4. Rejects with `451 4.7.1 Organization outbound email quota reached.` when exceeded
 */
export async function POST(req: NextRequest) {
  if (!await verifyInternalServiceSecret(req)) {
    return NextResponse.json(
      { ok: false, error: 'Unauthorized: Invalid internal service token.' },
      { status: 401 }
    );
  }

  try {
    const body = await req.json();
    const fromEmail = (body.fromEmail || '').toLowerCase().trim();
    const explicitOrgId = typeof body.orgId === 'string' ? body.orgId.trim() : '';
    const submissionId = typeof body.submissionId === 'string' ? body.submissionId.trim().slice(0, 128) : '';
    const actorUid = typeof body.actorUid === 'string' ? body.actorUid.trim().slice(0, 128) : '';
    const ownerEmail = typeof body.ownerEmail === 'string' ? body.ownerEmail.toLowerCase().trim() : '';
    const recipients = Array.isArray(body.recipients)
      ? Array.from(new Set<string>(body.recipients
          .filter((value: unknown) => typeof value === 'string' && value.length <= 320)
          .map((value: string) => value.toLowerCase().trim())))
      : [];
    if (submissionId && !/^[a-zA-Z0-9_-]{1,128}$/.test(submissionId)) {
      return NextResponse.json({ ok: false, error: 'Invalid submission ID.' }, { status: 400 });
    }
    const recipientCount = Number(body.recipientCount ?? (recipients.length || 1));
    if (!Number.isSafeInteger(recipientCount) || recipientCount < 1 || recipientCount > MAX_SES_RECIPIENTS ||
        recipients.length > MAX_SES_RECIPIENTS || recipients.length > recipientCount) {
      return NextResponse.json({ ok: false, error: `Use no more than ${MAX_SES_RECIPIENTS} recipients per message.` }, { status: 400 });
    }

    if (!fromEmail || !fromEmail.includes('@')) {
      return NextResponse.json(
        { ok: false, smtpCode: 553, smtpMessage: '553 5.1.7 Invalid sender address.' },
        { status: 400 }
      );
    }

    const domain = emailDomain(fromEmail);
    if (!domain) {
      return NextResponse.json(
        { ok: false, smtpCode: 553, smtpMessage: '553 5.1.7 Invalid sender domain.' },
        { status: 400 }
      );
    }

    const account = await resolveActiveMailAccount(domain);
    if (!account || (explicitOrgId && explicitOrgId !== account.id)) {
      return NextResponse.json(
        { ok: false, smtpCode: 553, smtpMessage: '553 5.7.1 Sender domain does not match an active workspace.' },
        { status: 403 }
      );
    }
    const orgRef = account.ref;
    const orgId = account.id;
    const [primary, alias, shared, sharedAlias] = await Promise.all([
      orgRef.collection('mailUsers').where('primaryEmail', '==', fromEmail).where('status', '==', 'active').limit(1).get(),
      orgRef.collection('mailUsers').where('aliases', 'array-contains', fromEmail).where('status', '==', 'active').limit(1).get(),
      orgRef.collection('mailSharedMailboxes').where('email', '==', fromEmail).limit(1).get(),
      orgRef.collection('mailSharedMailboxes').where('aliases', 'array-contains', fromEmail).limit(1).get(),
    ]);
    const senderRef = (primary.docs[0] ?? alias.docs[0] ?? shared.docs[0] ?? sharedAlias.docs[0])?.ref;
    if (!senderRef) {
      return NextResponse.json(
        { ok: false, smtpCode: 553, smtpMessage: '553 5.7.1 Sender is not an active address in this workspace.' },
        { status: 403 }
      );
    }
    if (account.get('primaryDomainId') && !await isActiveAccountDomain(account, domain, undefined, true)) {
      return NextResponse.json(
        { ok: false, smtpCode: 553, smtpMessage: '553 5.7.1 Sender domain is not available for outbound mail.' },
        { status: 403 }
      );
    }
    const isShared = senderRef.parent.id === 'mailSharedMailboxes';

    const txResult = await adminDb.runTransaction(async (tx) => {
      const submissionRef = submissionId
        ? orgRef.collection('mailQuotaSubmissions').doc(submissionId)
        : null;
      const [freshOrgDoc, existingSubmissionSnap, sender, binding] = await Promise.all([
        tx.get(orgRef),
        submissionRef ? tx.get(submissionRef) : Promise.resolve(null),
        tx.get(senderRef),
        tx.get(adminDb.collection('mailDomainBindings').doc(domain)),
      ]);
      const d = freshOrgDoc.data() || {};
      const exactAddress = (isShared ? sender.get('email') : sender.get('primaryEmail')) === fromEmail ||
        (Array.isArray(sender.get('aliases')) && sender.get('aliases').includes(fromEmail));
      if (!sender.exists || !exactAddress ||
          (isShared ? !isMailRouteAvailable(sender.get('routingStatus')) : sender.get('status') !== 'active')) {
        return { allowed: false, smtpCode: 553, smtpMessage: 'Sender address is no longer active.' };
      }
      if ((binding.exists && binding.get('orgId') !== orgId) || (d.primaryDomainId && (!binding.exists || binding.get('status') !== 'active'))) {
        return { allowed: false, smtpCode: 553, smtpMessage: 'Sender domain is no longer active.' };
      }
      if (binding.get('domainId')) {
        if (binding.get('domainId') !== domain) return { allowed: false, smtpCode: 553, smtpMessage: 'Sender domain binding is invalid.' };
        const domainRecord = await tx.get(orgRef.collection('domains').doc(domain));
        if (domainRecord.get('status') !== 'active' || domainRecord.get('sesIdentityCreated') !== true) {
          return { allowed: false, smtpCode: 553, smtpMessage: 'Sender domain is unavailable for outbound mail.' };
        }
      }
      if (actorUid) {
        const actor = await tx.get(orgRef.collection('mailUsers').doc(actorUid));
        if (!actor.exists || actor.get('status') !== 'active'
          || (ownerEmail && String(actor.get('primaryEmail') || '').trim().toLowerCase() !== ownerEmail)) {
          return { allowed: false, smtpCode: 553, smtpMessage: 'Sender mailbox is inactive or unavailable.' };
        }
        if (isShared) {
          const access = sharedInboxAccess(sender.get('delegates'), String(actor.get('primaryEmail') || ''));
          const canSend = access === 'FULL_ACCESS' || access === 'SEND_AS';
          if (!canSend) return { allowed: false, smtpCode: 553, smtpMessage: 'Shared inbox send access is required.' };
        } else if (actor.id !== sender.id) {
          return { allowed: false, smtpCode: 553, smtpMessage: 'Sender address does not belong to the authenticated mailbox.' };
        }
      }
      if (!isMailAccountActive(d) || d.mailOutboundPaused) {
        return { allowed: false, smtpCode: 451, smtpMessage: 'Organization outbound email is paused.' };
      }

      // Idempotent reservation: return existing submission state so callers reconcile instead of re-sending
      if (existingSubmissionSnap?.get('refunded') === true && existingSubmissionSnap.get('webmailReservation') !== true && existingSubmissionSnap.get('smtpQueueId') === body.smtpQueueId) {
        return { allowed: false, smtpCode: 451, smtpMessage: 'Prior queue attempt was refunded.' };
      }
      if (existingSubmissionSnap?.exists && (existingSubmissionSnap.get('refunded') !== true || existingSubmissionSnap.get('webmailReservation') === true)) {
        const prev = existingSubmissionSnap.data() || {};
        if (prev.fromEmail !== fromEmail || (prev.actorUid && prev.actorUid !== actorUid) ||
            (prev.ownerEmail && prev.ownerEmail !== ownerEmail) ||
            (Array.isArray(prev.recipients) && prev.recipients.length &&
              (prev.recipients.length !== recipients.length || !recipients.every((email) => prev.recipients.includes(email))))) {
          return { allowed: false, smtpCode: 553, smtpMessage: 'Submission ID is already bound to another message.' };
        }
        return {
          allowed: true,
          idempotentReplay: true,
          submissionRecord: {
            smtpQueueId: prev.smtpQueueId || null, providerConfirmed: !!prev.providerDeliveryUpdatedAt || prev.submissionStatus === 'submitted',
            submissionStatus: prev.submissionStatus || 'pending',
            canStartDispatch: prev.webmailReservation === true && !prev.dispatchClaim &&
              !prev.providerDeliveryUpdatedAt && prev.submissionStatus === 'pending',
            emailId: prev.emailId || null,
            threadId: prev.threadId || null,
            jmapSubmissionId: prev.jmapSubmissionId || null,
            deliveryState: prev.deliveryState || null,
            smtpMessage: prev.smtpMessage || null,
            recipientStatus: Array.isArray(prev.recipientStatus) ? prev.recipientStatus : null,
            failedRecipients: Array.isArray(prev.failedRecipients) ? prev.failedRecipients : null,
            error: prev.error ? 'Mail submission did not complete.' : null,
          },
          dailySent: d.mailDailySent ?? 0,
          monthlySent: d.mailMonthlySent ?? 0,
          dailyLimit: d.mailDailyLimit ?? 100,
          monthlyLimit: d.mailMonthlyLimit ?? 1000,
        };
      }

      const now = new Date();
      const nowMs = now.getTime();
      const thirtyDaysAgo = nowMs - 30 * 86_400_000;
      const quota = readMailQuota(d, now);
      const { hour: currentHourKey, day: currentDayKey, month: currentMonthKey,
        hourly: activeHourly, daily: rollingDailySent, monthly: currentMonthlySent, overagesEnabled } = quota;
      const dailyLimit = d.mailDailyLimit ?? 100;
      const monthlyLimit = d.mailMonthlyLimit ?? 1000;

      if (typeof d.mailHourlyLimit === 'number' && (activeHourly[currentHourKey] || 0) + recipientCount > d.mailHourlyLimit) {
        return { allowed: false, dailySent: rollingDailySent, monthlySent: currentMonthlySent, dailyLimit, monthlyLimit, smtpCode: 451, smtpMessage: '451 4.7.1 Organization hourly outbound quota reached.' };
      }
      const projectedDaily = rollingDailySent + recipientCount;
      const projectedMonthly = currentMonthlySent + recipientCount;
      // Paid plans with overages allow sends up to a 2x abuse ceiling while metering overage counts.
      const effectiveDailyCap = overagesEnabled ? dailyLimit * 2 : dailyLimit;
      const effectiveMonthlyCap = overagesEnabled ? monthlyLimit * 2 : monthlyLimit;

      if (projectedDaily > effectiveDailyCap || projectedMonthly > effectiveMonthlyCap) {
        return {
          allowed: false,
          smtpCode: 451,
          smtpMessage: '451 4.7.1 Organization outbound email quota reached.',
          dailySent: rollingDailySent,
          monthlySent: currentMonthlySent,
          dailyLimit,
          monthlyLimit,
        };
      }

      const monthlyOverage = overagesEnabled
        ? Math.min(recipientCount, Math.max(0, projectedMonthly - monthlyLimit))
        : 0;
      const newMonthlyOverage = quota.monthlyOverage + monthlyOverage;
      const newDailyOverage = overagesEnabled
        ? Math.max(0, projectedDaily - dailyLimit)
        : 0;

      if (submissionRef) {
        const groupRecipients: Record<string, string[]> = {};
        for (let offset = 0; offset < recipients.length; offset += 30) {
          const groups = await tx.get(orgRef.collection('mailGroups')
            .where('groupEmail', 'in', recipients.slice(offset, offset + 30)));
          for (const group of groups.docs) {
            const config = group.data();
            if (config.routingStatus && config.routingStatus !== 'active') continue;
            const groupEmail = String(config.groupEmail);
            const domain = groupEmail.split('@')[1];
            const members: unknown[] = Array.isArray(config.memberEmails) ? config.memberEmails : [];
            const external = [...new Set(members.flatMap(member => {
              if (typeof member !== 'string') return [];
              const email = member.trim().toLowerCase();
              return email.length <= 320 && /^[^\s@]+@[^\s@]+$/.test(email) && email.split('@')[1] !== domain ? [email] : [];
            }))];
            if (external.length) groupRecipients[groupEmail] = external;
          }
        }
        if (Buffer.byteLength(JSON.stringify(groupRecipients)) > 240_000) {
          return { allowed: false, smtpCode: 553, smtpMessage: 'Too many expanded group recipients for one submission.' };
        }
        tx.set(submissionRef, {
          fromEmail,
          fromDomain: domain,
          actorUid,
          ownerEmail,
          recipients,
          groupRecipients,
          recipientCount,
          monthlyOverage,
          dailyQuotaGeneration: quotaCount(d.mailDailyQuotaGeneration),
          monthlyQuotaGeneration: quotaCount(d.mailMonthlyQuotaGeneration),
          ...(typeof body.smtpQueueId === 'string' ? { smtpQueueId: body.smtpQueueId } : {}),
          submissionStatus: 'pending',
          ...(body.webmailReservation === true && !body.smtpQueueId ? { webmailReservation: true } : {}),
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
          expireAt: Timestamp.fromMillis(nowMs + 7 * 24 * 60 * 60 * 1000),
        });
      }

      const domainUsage = orgRef.collection('mailDomainUsage').doc(`${currentMonthKey}_${domain}`);
      tx.set(domainUsage, {
        month: currentMonthKey, domain, sent: FieldValue.increment(recipientCount),
        quotaGeneration: quotaCount(d.mailMonthlyQuotaGeneration),
        expireAt: Timestamp.fromMillis(nowMs + 90 * 86_400_000),
      }, { merge: true });

      // 3. Keep 30-day daily buckets for analytics/auditing
      const existingDaily: Record<string, number> = d.mailDailyBuckets || {};
      const activeDaily: Record<string, number> = {};
      for (const [key, count] of Object.entries(existingDaily)) {
        const bucketTime = new Date(key + 'T00:00:00.000Z').getTime();
        if (!isNaN(bucketTime) && bucketTime >= thirtyDaysAgo) {
          activeDaily[key] = typeof count === 'number' ? count : 0;
        }
      }

      activeHourly[currentHourKey] = (activeHourly[currentHourKey] || 0) + recipientCount;
      activeDaily[currentDayKey] = (activeDaily[currentDayKey] || 0) + recipientCount;

      tx.update(orgRef, {
        mailHourlyBuckets: activeHourly,
        mailDailyBuckets: activeDaily,
        mailDailySent: projectedDaily,
        mailQuotaSentToday: projectedDaily,
        mailMonthlySent: projectedMonthly,
        mailDailyOverageSent: newDailyOverage,
        mailMonthlyOverageSent: newMonthlyOverage,
        mailDailyBucket: currentDayKey,
        mailMonthlyBucket: currentMonthKey,
        updatedAt: FieldValue.serverTimestamp(),
      });

      return {
        allowed: true,
        smtpCode: 250,
        smtpMessage: '250 2.0.0 OK Outbound quota verified',
        dailySent: projectedDaily,
        monthlySent: projectedMonthly,
        dailyLimit,
        monthlyLimit,
        sesConfigurationSet: `revlet-ses-cfg-${(d.code || orgRef.id).toLowerCase()}`,
      };
    });

    return NextResponse.json(
      { ok: txResult.allowed, ...txResult },
      { status: txResult.allowed ? 200 : 429 }
    );
  } catch (err: any) {
    return handleApiError(err, { action: 'mail/v1/quota', fallbackMessage: 'Quota verification failed.', fallbackStatus: 500 });
  }
}

export async function GET(req: NextRequest) {
  if (!await verifyInternalServiceSecret(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }
  const query = req.nextUrl.searchParams;
  const orgId = query.get('orgId') || '';
  const submissionId = query.get('submissionId') || '';
  const actorUid = query.get('actorUid') || '';
  const ownerEmail = (query.get('ownerEmail') || '').toLowerCase();
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(submissionId) || !orgId || orgId.includes('/') || !actorUid || !ownerEmail) {
    return NextResponse.json({ ok: false, error: 'Invalid delivery lookup' }, { status: 400 });
  }
  const snapshot = await adminDb.collection('organizations').doc(orgId)
    .collection('mailQuotaSubmissions').doc(submissionId).get();
  const result = snapshot.data();
  if (!result || result.actorUid !== actorUid || result.ownerEmail !== ownerEmail) {
    return NextResponse.json({ ok: false, error: 'Delivery information unavailable' }, { status: 404 });
  }
  return NextResponse.json({ ok: true,
    deliveryState: result.deliveryState || 'queued',
    providerDeliveryUpdatedAt: result.providerDeliveryUpdatedAt || null,
    recipientStatus: Array.isArray(result.recipientStatus) ? result.recipientStatus : [],
  });
}

/**
 * PATCH /api/mail/v1/quota
 * Persists the final submission outcome for a reserved submissionId so retries
 * return the recorded result instead of sending duplicate emails.
 */
export async function PATCH(req: NextRequest) {
  if (!await verifyInternalServiceSecret(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const body = await req.json();
    const orgId = typeof body.orgId === 'string' ? body.orgId.trim() : '';
    const submissionId = typeof body.submissionId === 'string' ? body.submissionId.trim().slice(0, 128) : '';
    const submissionStatus = body.submissionStatus === 'submitted' || body.submissionStatus === 'failed'
      ? body.submissionStatus
      : null;
    const safeIdRe = /^[a-zA-Z0-9_-]{1,128}$/;
    const action = body.action === 'beginDispatch' || body.action === 'releaseDispatch' ? body.action : null;
    const dispatchClaim = typeof body.dispatchClaim === 'string' && /^[a-f0-9-]{36}$/i.test(body.dispatchClaim)
      ? body.dispatchClaim : null;
    if (!orgId || !safeIdRe.test(orgId) || !submissionId || !safeIdRe.test(submissionId) ||
        !(submissionStatus || action && dispatchClaim)) {
      return NextResponse.json(
        { ok: false, error: 'Valid orgId, submissionId, and submissionStatus are required.' },
        { status: 400 }
      );
    }

    const docRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailQuotaSubmissions')
      .doc(submissionId);

    const nowMs = Date.now();
    if (action) {
      const cancelledAttempt = docRef.collection('mailDispatchCancels').doc(dispatchClaim!);
      const allowed = await adminDb.runTransaction(async tx => {
        const [record, cancellation] = await tx.getAll(docRef, cancelledAttempt);
        if (!record.exists || record.get('webmailReservation') !== true ||
            record.get('submissionStatus') !== 'pending' || record.get('providerDeliveryUpdatedAt')) return false;
        const currentClaim = record.get('dispatchClaim');
        if (action === 'releaseDispatch') {
          if (currentClaim && currentClaim !== dispatchClaim) return false;
          if (!cancellation.exists) tx.create(cancelledAttempt, { expiresAt: Timestamp.fromMillis(nowMs + 7 * 86_400_000) });
          if (currentClaim) tx.update(docRef, { dispatchClaim: FieldValue.delete() });
        } else {
          if (cancellation.exists || currentClaim && currentClaim !== dispatchClaim) return false;
          const actorUid = record.get('actorUid');
          if (typeof actorUid !== 'string' || !safeIdRe.test(actorUid)) return false;
          const orgRef = docRef.parent.parent!;
          const [org, actor] = await tx.getAll(orgRef, orgRef.collection('mailUsers').doc(actorUid));
          if (org.get('mailServiceActive') !== true || org.get('mailOutboundPaused')
            || String(org.get('status')).toLowerCase() === 'suspended' || actor.get('status') !== 'active'
            || String(actor.get('primaryEmail') || '').trim().toLowerCase() !== record.get('ownerEmail')) return false;
          if (!currentClaim) tx.update(docRef, { dispatchClaim });
        }
        return true;
      });
      return NextResponse.json({ ok: allowed }, { status: allowed ? 200 : 409 });
    }
    await adminDb.runTransaction(async (tx) => {
      const record = await tx.get(docRef);
      if (!record.exists) throw new Error('Submission reservation is missing.');
      const hasProviderEvents = Boolean(record.data()?.providerDeliveryUpdatedAt);
      if (dispatchClaim && record.get('dispatchClaim') !== dispatchClaim) throw new Error('Dispatch claim is no longer active.');
      if (body.refundUnaccepted === true) {
        const isWebmailRejection = record.get('webmailReservation') === true && dispatchClaim !== null;
        const isSmtpRejection = submissionId.startsWith('smtp_') && typeof body.smtpQueueId === 'string' &&
          body.smtpQueueId && record.get('smtpQueueId') === body.smtpQueueId;
        if (submissionStatus !== 'failed' || (!isSmtpRejection && !isWebmailRejection)) {
          throw new Error('Reservation cannot be refunded');
        }
        if (record.get('refunded') === true) return;
        if (record.get('submissionStatus') !== 'pending' || hasProviderEvents) {
          throw new Error('Reservation cannot be refunded');
        }
        const orgRef = docRef.parent.parent!;
        const org = (await tx.get(orgRef)).data() || {};
        const count = quotaCount(record.get('recipientCount'));
        const created = String(record.get('createdAt'));
        const hour = created.slice(0, 13);
        const day = created.slice(0, 10);
        const month = created.slice(0, 7);
        const quota = readMailQuota(org, new Date(nowMs));
        const hourly = quota.hourly;
        const daily = { ...org.mailDailyBuckets };
        const sameDailyGeneration = quotaCount(record.get('dailyQuotaGeneration')) === quotaCount(org.mailDailyQuotaGeneration);
        const sameMonthlyGeneration = quotaCount(record.get('monthlyQuotaGeneration')) === quotaCount(org.mailMonthlyQuotaGeneration);
        if (sameDailyGeneration && hour in hourly) hourly[hour] = Math.max(0, hourly[hour] - count);
        if (day in daily) daily[day] = Math.max(0, daily[day] - count);
        const rolling = Object.values(hourly).reduce((sum, value) => sum + value, 0);
        const refundMonthly = sameMonthlyGeneration && month === quota.month;
        const fromDomain = record.get('fromDomain');
        const domainUsage = (sameMonthlyGeneration || month !== quota.month) &&
          typeof fromDomain === 'string' && /^[a-z0-9.-]{1,253}$/.test(fromDomain)
          ? await tx.get(orgRef.collection('mailDomainUsage').doc(`${month}_${fromDomain}`))
          : null;
        if (domainUsage?.exists && (domainUsage.get('quotaGeneration') == null ||
            quotaCount(domainUsage.get('quotaGeneration')) === quotaCount(record.get('monthlyQuotaGeneration')))) {
          tx.update(domainUsage.ref, { sent: Math.max(0, quotaCount(domainUsage.get('sent')) - count) });
        }
        tx.update(orgRef, {
          mailHourlyBuckets: hourly,
          mailDailyBuckets: daily,
          mailDailySent: rolling,
          mailQuotaSentToday: rolling,
          mailDailyBucket: quota.day,
          mailMonthlyBucket: quota.month,
          mailMonthlySent: Math.max(0, quota.monthly - (refundMonthly ? count : 0)),
          mailDailyOverageSent: quota.overagesEnabled ? Math.max(0, rolling - (org.mailDailyLimit ?? 100)) : 0,
          mailMonthlyOverageSent: Math.max(0, quota.monthlyOverage - (refundMonthly ? quotaCount(record.get('monthlyOverage')) : 0)),
        });
        tx.update(docRef, {
          refunded: true,
          submissionStatus: 'failed',
          ...(typeof body.error === 'string' ? { error: body.error.slice(0, 500) } : {}),
          updatedAt: new Date(nowMs).toISOString(),
        });
        return;
      }
      tx.set(docRef,
      {
        submissionStatus,
        ...(typeof body.emailId === 'string' ? { emailId: body.emailId } : {}),
        ...(typeof body.threadId === 'string' ? { threadId: body.threadId } : {}),
        ...(typeof body.jmapSubmissionId === 'string' ? { jmapSubmissionId: body.jmapSubmissionId } : {}),
        ...(!hasProviderEvents && typeof body.deliveryState === 'string' ? { deliveryState: body.deliveryState } : {}),
        ...(typeof body.smtpMessage === 'string' ? { smtpMessage: body.smtpMessage.slice(0, 500) } : {}),
        ...(!hasProviderEvents && Array.isArray(body.recipientStatus) ? { recipientStatus: body.recipientStatus } : {}),
        ...(!hasProviderEvents && Array.isArray(body.failedRecipients) ? { failedRecipients: body.failedRecipients } : {}),
        ...(typeof body.error === 'string' ? { error: 'Mail submission did not complete.' } : {}),
        updatedAt: new Date(nowMs).toISOString(),
        expireAt: Timestamp.fromMillis(nowMs + 7 * 24 * 60 * 60 * 1000),
      },
      { merge: true }
    );
    });

    return NextResponse.json({ ok: true });
  } catch (err: any) {
    return handleApiError(err, { action: 'mail/v1/quota', fallbackMessage: 'Failed to record submission outcome.', fallbackStatus: 500 });
  }
}
