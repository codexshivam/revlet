import { adminDb } from '@/firebase/admin';
import { callStalwartJmap, findStalwartAccountById, logMailAuditEvent } from '@/lib/mail-internal';

export const SPAM_TRASH_RETENTION_DAYS = (() => {
  const raw = Number(process.env.REVLET_SPAM_TRASH_RETENTION_DAYS);
  return Number.isInteger(raw) && raw > 0 && raw <= 365 ? raw : 14;
})();

const MAX_MESSAGES_PER_MAILBOX = 100;

function isSpamOrTrashMailbox(mb: { role?: unknown; name?: unknown }): boolean {
  const role = String(mb?.role || '').toLowerCase().trim();
  const name = String(mb?.name || '').toLowerCase().trim();
  return (
    role === 'junk' ||
    role === 'spam' ||
    role === 'trash' ||
    (!role && (name === 'spam' || name === 'junk' || name === 'trash'))
  );
}

/**
 * Permanently destroys Spam and Trash messages older than 14 days across all active
 * organizations via JMAP Email/set #destroy (triggering Stalwart RocksDB + Cloudflare R2
 * blob reclamation), while respecting active legal holds and tenant domain bindings.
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
      const orgStatus = String(orgData.status || '').toLowerCase();
      if (orgStatus === 'suspended' || orgStatus === 'pending deletion') continue;
      const domain = String(orgData.mailDomain || orgData.domain || '').toLowerCase().trim();
      let binding: FirebaseFirestore.DocumentSnapshot | null = domain
        ? await adminDb.collection('mailDomainBindings').doc(domain).get()
        : null;
      if (!binding || binding.data()?.orgId !== org.id) {
        const fallback = await adminDb
          .collection('mailDomainBindings')
          .where('orgId', '==', org.id)
          .limit(1)
          .get();
        binding = fallback.docs[0] ?? null;
      }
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
            ['Mailbox/get', { accountId, ids: null, properties: ['id', 'role', 'name'] }, 'mb'],
          ]);
          const mbList: Array<{ id?: string; role?: unknown; name?: unknown }> | undefined =
            mbResponse.find(([method, , call]) => method === 'Mailbox/get' && call === 'mb')?.[1]?.list;
          if (!Array.isArray(mbList)) {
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
                  conditions: [{ before: cutoff }, folderFilter],
                },
                sort: [{ property: 'receivedAt', isAscending: true }],
                limit: MAX_MESSAGES_PER_MAILBOX,
                calculateTotal: true,
              }, 'q'],
              ['Email/get', {
                accountId,
                '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
                properties: ['id', 'receivedAt', 'mailboxIds'],
              }, 'g'],
            ]);
            const query = responses.find(([method, , call]) => method === 'Email/query' && call === 'q')?.[1];
            const details = responses.find(([method, , call]) => method === 'Email/get' && call === 'g')?.[1];
            if (!Array.isArray(query?.ids) || !Array.isArray(details?.list) || typeof details.state !== 'string') {
              return { status: 'error' as const };
            }

            const eligibleIds = details.list
              .filter((item: any) =>
                typeof item.id === 'string' &&
                typeof item.receivedAt === 'string' &&
                Date.parse(item.receivedAt) < Date.parse(cutoff) &&
                Object.entries(item.mailboxIds || {}).some(
                  ([mbId, present]) => present === true && targetMailboxIds.has(mbId)
                )
              )
              .map((item: any) => item.id as string);

            const hasMore = query.total > query.ids.length || query.ids.length === MAX_MESSAGES_PER_MAILBOX;
            if (eligibleIds.length === 0) {
              return { status: 'done' as const, candidates: 0, destroyed: 0, hasMore };
            }

            const [currentOrg, currentMailbox, currentHolds, currentBinding] = await Promise.all([
              org.ref.get(), mailbox.ref.get(), holds.get(), binding.ref.get(),
            ]);
            const updated = currentOrg.data();
            const current = currentMailbox.data();
            const updatedStatus = String(updated?.status || '').toLowerCase();
            if (!currentHolds.empty || updated?.mailServiceActive !== true ||
                updatedStatus === 'suspended' || updatedStatus === 'pending deletion' || currentBinding.data()?.orgId !== org.id ||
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
            const destroyed = Array.isArray(result?.destroyed) ? result.destroyed.length : 0;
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
