import { isMailRouteAvailable, sharedInboxAccess } from '@/lib/email/shared-inbox-access';
import { activeAccountDomains, emailDomain, isMailAccountActive } from '@/lib/email/account-domains';
import { log } from '@/lib/observability/logger';
import { verifyMailInternalSecret } from '@/lib/security/mail-internal-auth';
import { z } from 'zod';
import sanitizeHtml from 'sanitize-html';
import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';

const field = z.enum(['from', 'to', 'subject', 'body']);
const ruleSchema = z.object({
  id: z.string().max(256), name: z.string().max(256), enabled: z.boolean(), matchType: z.enum(['any', 'all']),
  conditions: z.array(z.object({ field, operator: z.enum(['contains', 'equals', 'starts_with']), value: z.string().max(4096) })).max(64),
  actions: z.array(z.object({ type: z.enum(['move_to', 'star', 'mark_read', 'trash']), targetMailboxRole: z.string().max(256).optional() })).max(64),
});
const visualRule = z.object({ id: z.string().max(256), name: z.string().max(256), conditionField: field,
  conditionOperator: z.enum(['is', 'contains', 'starts_with']), conditionValue: z.string().max(4096),
  action: z.enum(['mark_read', 'star', 'apply_folder']), actionTarget: z.string().max(256).optional(), is_active: z.boolean().optional() });
const rules = z.array(z.union([ruleSchema, visualRule.transform(r => ({
  id: r.id, name: r.name, enabled: r.is_active !== false, matchType: 'all',
  conditions: [{ field: r.conditionField, operator: r.conditionOperator === 'is' ? 'equals' : r.conditionOperator, value: r.conditionValue }],
  actions: [r.action === 'apply_folder' ? { type: 'move_to', targetMailboxRole: r.actionTarget || 'archive' } : { type: r.action }],
}))])).max(100);
const labels = z.array(z.object({ id: z.string().max(256), name: z.string().max(256), color: z.string().max(64) })).max(500);
const snoozes = z.record(z.string().min(1).max(512), z.string().max(128));

const DEFAULT_IMAP_POP = {
  popStatus: 'disabled' as 'disabled' | 'all' | 'from_now',
  popDeleteBehavior: 'keep' as 'keep' | 'mark_read' | 'archive' | 'delete',
  imapEnabled: true,
  imapAutoExpunge: true,
  imapExpungeAction: 'archive' as 'archive' | 'trash' | 'delete_forever',
  imapFolderSizeLimit: 'unlimited' as 'unlimited' | 1000 | 2000 | 5000 | 10000,
};

function normalizeImapPop(raw: unknown, fallback = DEFAULT_IMAP_POP) {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const popStatus =
    input.popStatus === 'all' || input.popStatus === 'from_now' || input.popStatus === 'disabled'
      ? input.popStatus
      : fallback.popStatus;
  const popDeleteBehavior =
    input.popDeleteBehavior === 'keep' ||
    input.popDeleteBehavior === 'mark_read' ||
    input.popDeleteBehavior === 'archive' ||
    input.popDeleteBehavior === 'delete'
      ? input.popDeleteBehavior
      : fallback.popDeleteBehavior;
  const imapEnabled = typeof input.imapEnabled === 'boolean' ? input.imapEnabled : fallback.imapEnabled;
  const imapAutoExpunge =
    typeof input.imapAutoExpunge === 'boolean' ? input.imapAutoExpunge : fallback.imapAutoExpunge;
  const imapExpungeAction =
    input.imapExpungeAction === 'archive' ||
    input.imapExpungeAction === 'trash' ||
    input.imapExpungeAction === 'delete_forever'
      ? input.imapExpungeAction
      : fallback.imapExpungeAction;
  const rawLimit = input.imapFolderSizeLimit;
  const imapFolderSizeLimit =
    rawLimit === 'unlimited' || rawLimit === 1000 || rawLimit === 2000 || rawLimit === 5000 || rawLimit === 10000
      ? rawLimit
      : fallback.imapFolderSizeLimit;

  return {
    popStatus,
    popDeleteBehavior,
    imapEnabled,
    imapAutoExpunge,
    imapExpungeAction,
    imapFolderSizeLimit,
  };
}

function sanitizeSnippets(snippets: unknown[]) {
  return snippets.slice(0, 100).flatMap(value => {
    const snippet = z.object({ id: z.string(), title: z.string(), body: z.string(), shortcut: z.string().optional() }).safeParse(value);
    if (!snippet.success) return [];
    return [{ ...snippet.data, body: sanitizeHtml(snippet.data.body) }];
  });
}

function verifyInternalServiceSecret(req: NextRequest): Promise<boolean> {
  return verifyMailInternalSecret(req);
}

async function resolveOrgAndVerifyUser(orgIdInput: string, emailInput: string) {
  const email = emailInput.toLowerCase().trim();
  if (!email || !email.includes('@')) {
    return { error: 'Valid email is required', status: 400 as const };
  }

  const domain = email.split('@')[1] || '';
  let orgDoc: FirebaseFirestore.DocumentSnapshot | null = null;

  if (orgIdInput) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(orgIdInput)) return { error: 'Invalid organization', status: 400 as const };
    const snap = await adminDb.collection('organizations').doc(orgIdInput).get();
    if (!snap.exists) return { error: 'Organization not found', status: 404 as const };
    orgDoc = snap;
  }
  if (!orgDoc && domain) {
    const bindingSnap = await adminDb.collection('mailDomainBindings').doc(domain).get();
    const boundOrgId = bindingSnap.exists ? String(bindingSnap.data()?.orgId || '') : '';
    if (boundOrgId) {
      const boundOrgSnap = await adminDb.collection('organizations').doc(boundOrgId).get();
      if (boundOrgSnap.exists && boundOrgSnap.data()?.mailServiceActive === true) {
        orgDoc = boundOrgSnap;
      }
    }
    if (!orgDoc) {
      const snap = await adminDb
        .collection('organizations')
        .where('domain', '==', domain)
        .where('mailServiceActive', '==', true)
        .limit(2)
        .get();
      if (snap.size === 1) {
        orgDoc = snap.docs[0];
      }
    }
  }

  if (!orgDoc || !orgDoc.exists) {
    return { error: 'Organization not found', status: 404 as const };
  }

  if (!isMailAccountActive(orgDoc.data() || {})) {
    return { error: 'Organization mail service is unavailable', status: 403 as const };
  }

  // Verify user exists in the organization's mail directory (by primaryEmail, email, or alias) and is not suspended
  let userSnap = await orgDoc.ref
    .collection('mailUsers')
    .where('primaryEmail', '==', email)
    .limit(1)
    .get();

  if (userSnap.empty) {
    userSnap = await orgDoc.ref
      .collection('mailUsers')
      .where('email', '==', email)
      .limit(1)
      .get();
  }

  if (userSnap.empty) {
    userSnap = await orgDoc.ref
      .collection('mailUsers')
      .where('aliases', 'array-contains', email)
      .limit(1)
      .get();
  }

  if (userSnap.empty) {
    return { error: 'Mailbox user not found in organization', status: 403 as const };
  }

  const userDoc = userSnap.docs[0];
  const userData = userDoc.data() || {};
  // Require an active mailbox (blocks suspended, soft-deleted, or otherwise inactive mailboxes)
  if ((userData.status || 'active') !== 'active' || userData.deleted === true) {
    return { error: 'Mailbox user is suspended or deleted', status: 403 as const };
  }

  const primaryEmail = typeof userData.primaryEmail === 'string' ? userData.primaryEmail.trim().toLowerCase() : '';
  const domains = await activeAccountDomains(orgDoc);
  const activeAddresses = (values: unknown[]) => values.flatMap(value =>
    typeof value === 'string' && domains.has(emailDomain(value)) ? [value.trim().toLowerCase()] : []);
  if (!activeAddresses([primaryEmail]).length) {
    return { error: 'Mailbox domain is inactive', status: 403 as const };
  }
  const ownedEmails = activeAddresses([primaryEmail, ...(Array.isArray(userData.aliases) ? userData.aliases : [])]);
  return { orgDoc, email: primaryEmail, mailboxId: userDoc.id, userDoc, ownedEmails, activeAddresses };
}

function getEmailDocId(email: string): string {
  return encodeURIComponent(email.toLowerCase().trim());
}

async function readMailboxSettings(resolved: Exclude<Awaited<ReturnType<typeof resolveOrgAndVerifyUser>>, { error: string }>) {
  const col = resolved.orgDoc.ref.collection('mailUserSettings');
  const current = await col.doc(resolved.mailboxId).get();
  if (current.exists) return { current, data: current.data() || {} };
  const legacy = await col.doc(getEmailDocId(resolved.email)).get();
  const data = legacy.data();
  return { current, data: data && (!data.mailboxId || data.mailboxId === resolved.mailboxId) ? data : {} };
}

export async function GET(req: NextRequest) {
  if (!await verifyInternalServiceSecret(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const orgId = (req.nextUrl.searchParams.get('orgId') || '').trim();
    const emailInput = (req.nextUrl.searchParams.get('email') || '').trim();
    const resolved = await resolveOrgAndVerifyUser(orgId, emailInput);
    if ('error' in resolved) {
      return NextResponse.json({ ok: false, error: resolved.error }, { status: resolved.status });
    }

    const { data } = await readMailboxSettings(resolved);

    const storedRules = data.sieveRules ?? data.rules;
    const parsedRules = rules.safeParse(storedRules);
    const readableRules = parsedRules.success ? parsedRules.data : Array.isArray(storedRules)
      ? storedRules.slice(0, 100).flatMap(rule => {
          const result = rules.safeParse([rule]);
          return result.success ? result.data : [];
        })
      : [];

    const orgExternalClientsEnabled = resolved.orgDoc.get('mailImapPopEnabled') !== false;
    const orgAllowUserOverride = resolved.orgDoc.get('mailImapPopAllowUserOverride') !== false;
    const orgEnforcedRaw = resolved.orgDoc.get('mailImapPopDefaults');
    const orgEnforcedImapPop = orgEnforcedRaw ? normalizeImapPop(orgEnforcedRaw) : null;

    return NextResponse.json({
      ok: true,
      version: data.version ?? 0,
      rulesKnown: storedRules === undefined || parsedRules.success,
      rules: readableRules,
      customLabels: data.customLabels ?? [],
      snoozedUntilMap: data.snoozedUntilMap ?? {},
      settings: data.settings || null,
      orgImapPopPolicy: {
        externalClientsEnabled: orgExternalClientsEnabled,
        allowUserOverride: orgAllowUserOverride,
        enforcedSettings: orgEnforcedImapPop,
      },
      sieveRules: Array.isArray(data.sieveRules) ? data.sieveRules : null,
      snippets: Array.isArray(data.snippets) ? sanitizeSnippets(data.snippets) : null,
      identityOverrides:
        data.identityOverrides && typeof data.identityOverrides === 'object'
          ? data.identityOverrides
          : null,
      updatedAt: data.updatedAt || null,
    });
  } catch (err) {
    log('error', '[mail/v1/user-settings GET]', { action: 'user-settings', error: err });
    return NextResponse.json({ ok: false, error: 'Internal server error' }, { status: 500 });
  }
}

// Serialize the mail-server side effects as well as the Firestore settings update.
export async function POST(req: NextRequest) {
  if (!await verifyInternalServiceSecret(req)) return NextResponse.json({ ok: false }, { status: 401 });
  const body = await req.json();
  if (typeof body.orgId !== 'string' || typeof body.email !== 'string' ||
      typeof body.writer !== 'string' || !/^[a-f0-9-]{36}$/.test(body.writer) ||
      !['acquire', 'release', 'resolve'].includes(body.action)) return NextResponse.json({ ok: false }, { status: 400 });
  if (body.action === 'acquire') {
    const input = body.input || {};
    const incomingRules = input.rules ?? input.sieveRules;
    if ((incomingRules !== undefined && !rules.safeParse(incomingRules).success) ||
        (input.customLabels !== undefined && !labels.safeParse(input.customLabels).success) ||
        (input.snoozedUntilMap !== undefined && !snoozes.safeParse(input.snoozedUntilMap).success))
      return NextResponse.json({ ok: false, error: 'Invalid settings.' }, { status: 400 });
  }
  const resolved = await resolveOrgAndVerifyUser(body.orgId, body.email);
  if ('error' in resolved) return NextResponse.json({ ok: false }, { status: resolved.status });
  const ref = resolved.orgDoc.ref.collection('mailSettingsWriters').doc(resolved.mailboxId);
  const outcome = await adminDb.runTransaction(async tx => {
    const current = (await tx.get(ref)).data();
    if (body.action === 'resolve') {
      const receipt = await tx.get(resolved.orgDoc.ref.collection('mailSettingsCommits').doc(body.writer));
      if (receipt.exists && receipt.get('mailboxId') === resolved.mailboxId) return 'committed';
      if (!current || current.writer !== body.writer || current.expiresAt.toMillis() <= Date.now()) return 'unknown';
      // Fence a still-running PUT before allowing its caller to restore the Sieve script.
      tx.update(ref, { cancelled: true, expiresAt: new Date(Date.now() + 120_000) });
      return 'cancelled';
    }
    if (body.action === 'release') {
      if (current?.writer === body.writer) tx.delete(ref);
      return true;
    }
    if (current && current.expiresAt.toMillis() > Date.now() && current.writer !== body.writer) return false;
    tx.set(ref, { writer: body.writer, expiresAt: new Date(Date.now() + 120_000) });
    return true;
  });
  return NextResponse.json({ ok: Boolean(outcome), outcome }, { status: outcome ? 200 : 409 });
}

export async function PUT(req: NextRequest) {
  if (!await verifyInternalServiceSecret(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const raw = await req.text();
    if (Buffer.byteLength(raw) > 524288) return NextResponse.json({ ok: false }, { status: 413 });
    const body = JSON.parse(raw);
    const orgId = typeof body?.orgId === 'string' ? body.orgId.trim() : '';
    const emailInput = typeof body?.email === 'string' ? body.email.trim() : '';

    const resolved = await resolveOrgAndVerifyUser(orgId, emailInput);
    if ('error' in resolved) {
      return NextResponse.json({ ok: false, error: resolved.error }, { status: resolved.status });
    }

    const { current: existingSnap, data: existing } = await readMailboxSettings(resolved);
    const docRef = existingSnap.ref;

    const updatePayload: FirebaseFirestore.DocumentData = {
      mailboxId: resolved.mailboxId,
      email: resolved.email,
      orgId: resolved.orgDoc.id,
      updatedAt: FieldValue.serverTimestamp(),
    };

    if (body.settings && typeof body.settings === 'object') {
      const prevSettings = (existing.settings && typeof existing.settings === 'object'
        ? existing.settings
        : {}) as Record<string, unknown>;
      const incoming = body.settings as Record<string, unknown>;

      const trustedSenders = Array.isArray(incoming.trustedSenders)
        ? Array.from(
            new Set(
              incoming.trustedSenders
                .filter((s): s is string => typeof s === 'string' && s.includes('@'))
                .map((s) => s.toLowerCase().trim())
            )
          ).slice(0, 500)
        : Array.isArray(prevSettings.trustedSenders)
          ? prevSettings.trustedSenders
          : [];

      const blockedSenders = Array.isArray(incoming.blockedSenders)
        ? Array.from(
            new Set(
              incoming.blockedSenders
                .filter((s): s is string => typeof s === 'string' && s.includes('@'))
                .map((s) => s.toLowerCase().trim())
            )
          ).slice(0, 500)
        : Array.isArray(prevSettings.blockedSenders)
          ? prevSettings.blockedSenders
          : [];

      const allowUserImapPopOverride = resolved.orgDoc.get('mailImapPopAllowUserOverride') !== false;
      const prevImapPop = normalizeImapPop(prevSettings.imapPop ?? resolved.orgDoc.get('mailImapPopDefaults'));
      const imapPop = allowUserImapPopOverride && incoming.imapPop !== undefined
        ? normalizeImapPop(incoming.imapPop, prevImapPop)
        : prevImapPop;

      updatePayload.settings = {
        pageSize:
          typeof incoming.pageSize === 'number' && incoming.pageSize >= 10 && incoming.pageSize <= 200
            ? incoming.pageSize
            : typeof prevSettings.pageSize === 'number'
              ? prevSettings.pageSize
              : 50,
        undoSendSeconds:
          typeof incoming.undoSendSeconds === 'number' &&
          [0, 5, 10, 20, 30].includes(incoming.undoSendSeconds)
            ? incoming.undoSendSeconds
            : typeof prevSettings.undoSendSeconds === 'number'
              ? prevSettings.undoSendSeconds
              : 5,
        defaultReplyMode:
          (incoming.defaultReplyMode === 'reply_all' || incoming.defaultReplyMode === 'reply')
            ? incoming.defaultReplyMode
            : prevSettings.defaultReplyMode === 'reply_all'
              ? 'reply_all'
              : 'reply',
        keyboardShortcuts:
          typeof incoming.keyboardShortcuts === 'boolean'
            ? incoming.keyboardShortcuts
            : typeof prevSettings.keyboardShortcuts === 'boolean'
              ? prevSettings.keyboardShortcuts
              : true,
        conversationView:
          typeof incoming.conversationView === 'boolean'
            ? incoming.conversationView
            : typeof prevSettings.conversationView === 'boolean'
              ? prevSettings.conversationView
              : true,
        newestOnTop:
          typeof incoming.newestOnTop === 'boolean'
            ? incoming.newestOnTop
            : typeof prevSettings.newestOnTop === 'boolean'
              ? prevSettings.newestOnTop
              : false,
        readingPaneLayout: ['right', 'bottom', 'off'].includes(String(incoming.readingPaneLayout))
          ? incoming.readingPaneLayout : prevSettings.readingPaneLayout ?? 'right',
        theme: ['light', 'dark'].includes(String(incoming.theme)) ? incoming.theme : prevSettings.theme ?? 'light',
        desktopNotifications:
          typeof incoming.desktopNotifications === 'boolean'
            ? incoming.desktopNotifications
            : Boolean(prevSettings.desktopNotifications),
        trustedSenders,
        blockedSenders,
        imapPop,
      };
    }

    const incomingRules = body.rules ?? body.sieveRules;
    if (incomingRules !== undefined) updatePayload.sieveRules = rules.parse(incomingRules);
    if (body.customLabels !== undefined) updatePayload.customLabels = labels.parse(body.customLabels);
    if (body.snoozedUntilMap !== undefined) updatePayload.snoozedUntilMap = snoozes.parse(body.snoozedUntilMap);
    if (Array.isArray(body.snippets)) {
      updatePayload.snippets = sanitizeSnippets(body.snippets);
    }
    const batch = adminDb.batch();
    if (body.identityOverrides && typeof body.identityOverrides === 'object') {
      const senders = new Set(resolved.ownedEmails);
      const delegated = new Map<string, Array<string>>();
      const shared = await resolved.orgDoc.ref.collection('mailSharedMailboxes').get();
      for (const doc of shared.docs) {
        const mailbox = doc.data();
        const accessLevel = sharedInboxAccess(mailbox.delegates, resolved.email);
        if (!isMailRouteAvailable(mailbox.routingStatus) || !accessLevel) continue;
        if (!resolved.activeAddresses([mailbox.email]).length) continue;
        const addresses = new Set(resolved.activeAddresses([mailbox.email, ...(Array.isArray(mailbox.aliases) ? mailbox.aliases : [])]));
        for (const address of addresses) {
          const grants = delegated.get(address) || [];
          grants.push(accessLevel);
          delegated.set(address, grants);
        }
      }
      for (const [address, [level, ...conflicts]] of delegated) {
        if (!conflicts.length && (level === 'FULL_ACCESS' || level === 'SEND_AS')) senders.add(address);
      }
      updatePayload.identityOverrides = Object.fromEntries(Object.entries(body.identityOverrides)
        .filter(([email]) => senders.has(email.toLowerCase())));

      const edited = typeof body.editedIdentity === 'string' ? body.editedIdentity : null;
      if (edited && !senders.has(edited)) {
        return NextResponse.json({ ok: false, error: 'Sending identity no longer available.' }, { status: 409 });
      }
      const primaryOverride = updatePayload.identityOverrides[resolved.email];
      if (edited === resolved.email && typeof primaryOverride?.name === 'string' && primaryOverride.name.trim()) {
        batch.update(resolved.userDoc.ref, {
          displayName: primaryOverride.name.trim(),
          updatedAt: new Date().toISOString(),
        }, { lastUpdateTime: resolved.userDoc.updateTime! });
      }
    }

    if (body.version !== undefined && body.version !== (existing.version ?? 0))
      return NextResponse.json({ ok: false, error: 'Settings changed. Reload and retry.' }, { status: 409 });
    updatePayload.version = (existing.version ?? 0) + 1;
    if (existingSnap.exists) batch.update(docRef, updatePayload, { lastUpdateTime: existingSnap.updateTime! });
    else batch.create(docRef, { ...existing, ...updatePayload });
    const leaseRef = resolved.orgDoc.ref.collection('mailSettingsWriters').doc(resolved.mailboxId);
    const lease = await leaseRef.get();
    if (body.writer || (lease.exists && lease.get('expiresAt').toMillis() > Date.now())) {
      if (!lease.exists || lease.get('writer') !== body.writer || lease.get('cancelled') ||
          lease.get('expiresAt').toMillis() <= Date.now())
        return NextResponse.json({ ok: false, error: 'Settings are being updated.' }, { status: 409 });
      batch.delete(leaseRef, { lastUpdateTime: lease.updateTime! });
      batch.create(resolved.orgDoc.ref.collection('mailSettingsCommits').doc(body.writer), {
        mailboxId: resolved.mailboxId, expiresAt: new Date(Date.now() + 86_400_000),
      });
    }
    await batch.commit();
    const saved = { ...existing, ...updatePayload };

    return NextResponse.json({
      ok: true,
      settings: saved.settings || null,
      sieveRules: Array.isArray(saved.sieveRules) ? saved.sieveRules : [],
      snippets: Array.isArray(saved.snippets) ? saved.snippets : [],
      identityOverrides: saved.identityOverrides || {},
    });
  } catch (err) {
    log('error', '[mail/v1/user-settings PUT]', { action: 'user-settings', error: err });
    return NextResponse.json({ ok: false, error: 'Internal server error' }, { status: 500 });
  }
}
