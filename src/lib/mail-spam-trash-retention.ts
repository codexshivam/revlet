import { adminDb } from '@/firebase/admin';
import { callStalwartJmap, findStalwartAccountById, logMailAuditEvent } from '@/lib/mail-internal';

export const SPAM_TRASH_RETENTION_DAYS = (() => {
  const raw = Number(process.env.REVLET_SPAM_TRASH_RETENTION_DAYS);
  return Number.isInteger(raw) && raw > 0 && raw <= 365 ? raw : 14;
})();

const MAX_MESSAGES_PER_MAILBOX = 100;

function isSpamOrTrashMailbox(mb: { role?: unknown }): boolean {
  return ['junk', 'spam', 'trash'].includes(String(mb?.role || '').toLowerCase());
}

/**
 * Permanently destroys Spam and Trash messages older than 14 days across all active
 * organizations via JMAP Email/set. Stalwart separately reclaims unreferenced R2 blobs.
 * Active legal holds and tenant domain bindings are checked before each deletion.
 */
export async function reconcileSpamAndTrashMail() {
  const now = Date.now();
  const cutoff = new Date(now - SPAM_TRASH_RETENTION_DAYS * 86_400_000).toISOString();
  const disabled = process.env.REVLET_DISABLE_SPAM_TRASH_PURGE === 'true';
  const report = {
    retentionDays: SPAM_TRASH_RETENTION_DAYS,
    cutoff,
    disabled,
    organizations: 0,
    mailboxes: 0,
    heldOrganizations: 0,
    candidates: 0,
    destroyed: 0,
    failedMailboxes: 0,
    morePending: 0,
  };

  if (disabled) return report;

  const orgs = await adminDb
    .collection('organizations')
    .where('mailServiceActive', '==', true)
    .get();

  for (const org of orgs.docs) {
    try {
      const orgData = org.data();
      if (orgData.status === 'suspended') continue;
      const domain = String(orgData.mailDomain || orgData.domain || '').toLowerCase().trim();
      const binding = domain ? await adminDb.collection('mailDomainBindings').doc(domain).get() : null;
      if (!binding || binding.data()?.orgId !== org.id) continue;
      report.organizations++;

      const holds = org.ref.collection('mailLegalHolds').where('status', '==', 'active').limit(1);
      if (!(await holds.get()).empty) {
        report.heldOrganizations++;
        continue;
      }

      const mailboxes = await org.ref.collection('mailUsers').where('status', '==', 'active').get();
      for (const mailbox of mailboxes.docs) {
        report.mailboxes++;
        try {
          const { primaryEmail, stalwartAccountId } = mailbox.data();
          if (typeof primaryEmail !== 'string' || typeof stalwartAccountId !== 'string') {
            report.failedMailboxes++;
            continue;
          }
          const account = await findStalwartAccountById(stalwartAccountId);
          if (String(account?.emailAddress || '').toLowerCase() !== primaryEmail.toLowerCase()) {
            report.failedMailboxes++;
            continue;
          }
          const accountId = stalwartAccountId;

          const mbResponse = await callStalwartJmap([
            ['Mailbox/get', { accountId, ids: null, properties: ['id', 'role'] }, 'mb'],
          ]);
          const folders = mbResponse.find(([method, , call]) => method === 'Mailbox/get' && call === 'mb')?.[1];
          const mbList: Array<{ id?: string; role?: unknown }> | undefined = folders?.list;
          if (folders?.accountId !== accountId || !Array.isArray(mbList)) {
            report.failedMailboxes++;
            continue;
          }

          const targetMailboxIds = new Set(
            mbList
              .filter((mb) => typeof mb?.id === 'string' && mb.id && isSpamOrTrashMailbox(mb))
              .map((mb) => String(mb.id))
          );
          if (targetMailboxIds.size === 0) continue;

          const folderConditions = [...targetMailboxIds].map((id) => ({ inMailbox: id }));
          const folderFilter = folderConditions.length === 1
            ? folderConditions[0]
            : { operator: 'OR', conditions: folderConditions };

          const runMailboxAttempt = async () => {
            const responses = await callStalwartJmap([
              ['Email/query', {
                accountId,
                filter: {
                  operator: 'AND',
                  conditions: [
                    { before: cutoff, notKeyword: '$draft' }, folderFilter,
                    { operator: 'NOT', conditions: [{ inMailboxOtherThan: [...targetMailboxIds] }] },
                  ],
                },
                sort: [{ property: 'receivedAt', isAscending: true }],
                limit: MAX_MESSAGES_PER_MAILBOX,
                calculateTotal: true,
              }, 'q'],
              ['Email/get', {
                accountId,
                '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
                properties: ['id', 'receivedAt', 'mailboxIds', 'keywords'],
              }, 'g'],
            ]);
            const query = responses.find(([method, , call]) => method === 'Email/query' && call === 'q')?.[1];
            const details = responses.find(([method, , call]) => method === 'Email/get' && call === 'g')?.[1];
            if (query?.accountId !== accountId || details?.accountId !== accountId ||
                !Array.isArray(query.ids) || !Array.isArray(details.list) || !details.state) {
              return { status: 'error' as const };
            }

            const queriedIds = new Set(query.ids);
            const eligibleIds = details.list.flatMap((item: any) => {
              if (!queriedIds.has(item?.id) || typeof item.receivedAt !== 'string' ||
                  !(Date.parse(item.receivedAt) < Date.parse(cutoff)) || item.keywords?.$draft) return [];
              const memberships = Object.keys(item.mailboxIds || {}).filter(id => item.mailboxIds[id] === true);
              return memberships.length && memberships.every(id => targetMailboxIds.has(id)) ? [item.id] : [];
            });

            const hasMore = query.total > query.ids.length || query.ids.length === MAX_MESSAGES_PER_MAILBOX;
            if (eligibleIds.length === 0) {
              return { status: 'done' as const, candidates: 0, destroyed: 0, hasMore };
            }

            const [currentOrg, currentMailbox, currentHolds, currentBinding] = await Promise.all([
              org.ref.get(), mailbox.ref.get(), holds.get(), binding.ref.get(),
            ]);
            const updated = currentOrg.data();
            const current = currentMailbox.data();
            if (!currentHolds.empty || updated?.mailServiceActive !== true ||
                updated?.status === 'suspended' || currentBinding.data()?.orgId !== org.id ||
                current?.status !== 'active' || current.stalwartAccountId !== accountId ||
                current.primaryEmail !== primaryEmail) {
              return { status: 'skipped' as const, candidates: eligibleIds.length, destroyed: 0, hasMore: false };
            }

            const removal = await callStalwartJmap([
              ['Email/set', { accountId, ifInState: details.state, destroy: eligibleIds }, 'd'],
            ]);
            const errResp = removal.find(([method, , call]) => method === 'error' && call === 'd')?.[1];
            if (errResp?.type === 'stateMismatch') {
              return { status: 'stateMismatch' as const };
            }
            const result = removal.find(([method, , call]) => method === 'Email/set' && call === 'd')?.[1];
            const destroyedIds = result?.accountId === accountId && Array.isArray(result.destroyed)
              ? new Set(result.destroyed) : new Set();
            const destroyed = eligibleIds.filter((id: string) => destroyedIds.has(id)).length;
            return {
              status: destroyed === eligibleIds.length ? ('done' as const) : ('partial' as const),
              candidates: eligibleIds.length,
              destroyed,
              hasMore,
            };
          };

          let outcome = await runMailboxAttempt();
          if (outcome.status === 'stateMismatch') {
            outcome = await runMailboxAttempt();
          }

          if (outcome.status === 'error' || outcome.status === 'stateMismatch') {
            report.failedMailboxes++;
            continue;
          }
          report.candidates += outcome.candidates;
          if (outcome.hasMore) report.morePending++;
          report.destroyed += outcome.destroyed;
          if (outcome.status === 'partial') report.failedMailboxes++;
          if (outcome.destroyed > 0) {
            await logMailAuditEvent({
              orgId: org.id,
              actorUid: 'system-cron',
              action: 'MAIL_SPAM_TRASH_PURGED',
              target: mailbox.id,
              metadata: {
                retentionDays: SPAM_TRASH_RETENTION_DAYS,
                cutoff,
                destroyed: outcome.destroyed,
              },
            });
          }
        } catch (mailboxErr) {
          console.error('[spam-trash-retention] Mailbox purge failed:', { orgId: org.id, mailboxId: mailbox.id, err: mailboxErr });
          report.failedMailboxes++;
        }
      }
    } catch (orgErr) {
      console.error('[spam-trash-retention] Org reconciliation failed:', { orgId: org.id, err: orgErr });
      report.failedMailboxes++;
    }
  }

  return report;
}
