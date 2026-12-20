import { actionFailure } from '@/lib/security/api-error';
import { adminDb } from '@/firebase/admin';
import { verifyUserOrgAccess } from '@/app/actions/auth-helper';
import { validateAndSanitizeInput, stripScripts } from '@/lib/security/sanitize';
import { assertActiveMailDomainBinding, isEmailAddressTakenInOrg, reserveMailRoutingChange, logMailAuditEvent, callStalwartJmap, dispatchStalwartApi, ensureStalwartDomainId, syncStalwartUserPrincipal } from '@/lib/mail-internal';
import { resolveOrgPlanTier } from '@/lib/revenuecat-plans';
import { isValidEmailAddress, toIsoSafe, validateEmailLocalPart } from './shared';

export interface MailGroupRecord {
  id: string;
  name: string;
  groupEmail: string;
  orgUnitPath: string;
  memberEmails: string[];
  routingStatus?: 'pending' | 'active' | 'failed';
  createdAt: string;
  updatedAt: string;
}

const MAX_ALIASES_PER_USER = 25;

const MAX_MEMBERS_PER_GROUP = 500;

export async function syncStalwartGroupPrincipal(params: {
  groupEmail: string;
  name: string;
  memberEmails: string[];
  isCreate?: boolean;
}) {
  const cleanEmail = params.groupEmail.toLowerCase().trim();
  const [localPart, domainPart] = cleanEmail.split('@');
  if (!localPart || !domainPart) throw new Error('Invalid group address.');

  const domainId = await ensureStalwartDomainId(domainPart);
  if (!domainId) throw new Error('The group domain is unavailable on the mail server.');

  const mlResponses = await callStalwartJmap([
    ['x:MailingList/get', { accountId: 'b', ids: null }, 'mlList'],
  ]);
  const mlList = mlResponses.find((r) => r[0] === 'x:MailingList/get' && r[2] === 'mlList')?.[1]?.list;
  if (!Array.isArray(mlList)) throw new Error('Cannot verify existing mail groups.');
  const existingMl = mlList.find(
    (m) => (m.emailAddress || '').toLowerCase() === cleanEmail
  );
  if (existingMl && params.isCreate) throw new Error('A provider route already exists for this group address.');

  const recipientsEntries = new Map<string, boolean>();
  for (const member of params.memberEmails || []) {
    const cleanMem = member.toLowerCase().trim();
    if (cleanMem && cleanMem !== '__proto__' && cleanMem !== 'constructor' && cleanMem !== 'prototype') {
      recipientsEntries.set(cleanMem, true);
    }
  }
  const recipientsMap: Record<string, boolean> = Object.fromEntries(recipientsEntries);

  if (!existingMl) {
    const result = await callStalwartJmap([
      [
        'x:MailingList/set',
        {
          accountId: 'b',
          create: {
            ml0: {
              name: localPart,
              domainId,
              description: params.name || localPart,
              recipients: recipientsMap,
            },
          },
        },
        'createMl',
      ],
    ]);
    const created = result.find(([method, , tag]) => method === 'x:MailingList/set' && tag === 'createMl')?.[1]?.created?.ml0;
    if (!created?.id) throw new Error('The mail server did not create the group.');
  } else {
    const result = await callStalwartJmap([
      [
        'x:MailingList/set',
        {
          accountId: 'b',
          update: {
            [existingMl.id]: {
              description: params.name || existingMl.description || localPart,
              recipients: recipientsMap,
            },
          },
        },
        'updMl',
      ],
    ]);
    const updated = result.find(([method, , tag]) => method === 'x:MailingList/set' && tag === 'updMl')?.[1]?.updated;
    if (!updated || !Object.hasOwn(updated, existingMl.id)) throw new Error('The mail server did not update the group.');
  }
}

async function validateGroupDestinations(orgId: string, groupEmail: string, members: string[], allowed: unknown) {
  const domain = groupEmail.split('@')[1];
  const approved = new Set(Array.isArray(allowed)
    ? allowed.filter((address): address is string => typeof address === 'string').map((address) => address.toLowerCase().trim())
    : []);
  for (const member of members) {
    if (member === groupEmail || (member.split('@')[1] !== domain && !approved.has(member))) {
      throw new Error('Group recipients must be on this domain or explicitly approved for external forwarding.');
    }
  }
  const localMembers = members.filter(member => member.split('@')[1] === domain);
  if (!localMembers.length) return;
  const users = await adminDb.collection('organizations').doc(orgId).collection('mailUsers').get();
  const activeAddresses = new Set(users.docs.flatMap((doc) => {
    const user = doc.data();
    if ((user.status || 'active') !== 'active') return [];
    return [user.primaryEmail, ...(Array.isArray(user.aliases) ? user.aliases : [])]
      .filter((address): address is string => typeof address === 'string')
      .map(address => address.trim().toLowerCase());
  }));
  if (localMembers.some(member => !activeAddresses.has(member))) {
    throw new Error('Local group recipients must be active mailboxes or their aliases.');
  }
}

export async function manageMailUserAlias(
  idToken: string,
  orgId: string,
  userId: string,
  action: 'add' | 'update' | 'remove',
  payload: { aliasPrefix?: string; targetAlias?: string; updatedAliasPrefix?: string }
) {
  if (!orgId || !userId) return { success: false, error: 'Missing parameters.' };
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const { uid, email, orgData } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);
    const domain = await assertActiveMailDomainBinding(orgId, orgData);

    const requestedAliases = [payload.aliasPrefix, payload.updatedAliasPrefix]
      .filter((prefix): prefix is string => Boolean(prefix))
      .map(prefix => `${prefix}@${domain}`);
    releaseRouting = await reserveMailRoutingChange(orgId, [...requestedAliases, payload.targetAlias || '']);
    const userRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailUsers')
      .doc(userId);

    const userDoc = await userRef.get();
    if (!userDoc.exists) {
      return { success: false, error: 'Email account not found.' };
    }

    const userData = userDoc.data()!;
    if (userData.status === 'deleted') {
      return { success: false, error: 'Deleted email accounts cannot modify aliases. Recover the account first.' };
    }
    const isDisabled = userData.status !== 'active';
    const currentAliases: string[] = Array.isArray(userData.aliases) ? [...userData.aliases] : [];
    const originalAliases = [...currentAliases];
    let oldAddress: string | undefined;
    let replacementAddress: string | undefined;

    if (action === 'add') {
      const isPaidPlan = resolveOrgPlanTier(orgData) === 'pro';
      if (!isPaidPlan && currentAliases.length >= MAX_ALIASES_PER_USER) {
        return {
          success: false,
          error: `Standard allows up to ${MAX_ALIASES_PER_USER} aliases per email account. Upgrade to Pro for unlimited aliases.`,
        };
      }
      const prefixCheck = validateEmailLocalPart(payload.aliasPrefix || '', 'Alias username');
      if (!prefixCheck.valid) {
        return { success: false, error: prefixCheck.error };
      }
      const newAlias = `${prefixCheck.prefix}@${domain}`;
      const conflict = await isEmailAddressTakenInOrg(orgId, newAlias);
      if (conflict) {
        return { success: false, error: conflict };
      }
      currentAliases.push(newAlias);
    } else if (action === 'update') {
      const oldAlias = (payload.targetAlias || '').toLowerCase().trim();
      const idx = currentAliases.findIndex((a) => a.toLowerCase() === oldAlias);
      if (idx === -1) {
        return { success: false, error: 'Alias to update was not found on this user.' };
      }
      const prefixCheck = validateEmailLocalPart(
        payload.updatedAliasPrefix || '',
        'Alias username'
      );
      if (!prefixCheck.valid) {
        return { success: false, error: prefixCheck.error };
      }
      const updatedAlias = `${prefixCheck.prefix}@${domain}`;
      if (updatedAlias !== oldAlias) {
        const conflict = await isEmailAddressTakenInOrg(orgId, updatedAlias);
        if (conflict) {
          return { success: false, error: conflict };
        }
        oldAddress = oldAlias;
        replacementAddress = updatedAlias;
        currentAliases[idx] = updatedAlias;
      }
    } else if (action === 'remove') {
      const target = (payload.targetAlias || '').toLowerCase().trim();
      if (currentAliases.some(alias => alias.toLowerCase() === target)) oldAddress = target;
      const filtered = currentAliases.filter((a) => a.toLowerCase() !== target);
      currentAliases.length = 0;
      currentAliases.push(...filtered);
    } else {
      return { success: false, error: 'Invalid alias action.' };
    }

    const updatedAt = new Date().toISOString();

    const groupCollection = adminDb.collection('organizations').doc(orgId).collection('mailGroups');
    const groupChanges = oldAddress ? (await groupCollection.get()).docs.flatMap(doc => {
      const group = doc.data() as MailGroupRecord;
      const previous = Array.isArray(group.memberEmails) ? group.memberEmails : [];
      if (!previous.some(address => address.trim().toLowerCase() === oldAddress)) return [];
      const members = previous.flatMap(address => address.trim().toLowerCase() === oldAddress
        ? (replacementAddress ? [replacementAddress] : [])
        : [address]);
      return [{ ref: doc.ref, group, previous, members: [...new Set(members)] }];
    }) : [];
    if (groupChanges.length >= 500) throw new Error('Too many affected mail groups for one alias change.');

    const syncAliases = (aliases: string[]) => syncStalwartUserPrincipal({
      primaryEmail: userData.primaryEmail,
      displayName: userData.displayName || userData.firstName,
      orgUnitPath: userData.orgUnitPath || '/',
      aliases,
      domain,
      isCatchAllTarget: !isDisabled && orgData.mailCatchAllUserId === userId,
      disabled: isDisabled,
      expectedPrincipalId: userData.stalwartAccountId || null,
    });

    const attemptedGroups: typeof groupChanges = [];
    try {
      await syncAliases(currentAliases);
      const batch = adminDb.batch();
      batch.update(userRef, { aliases: currentAliases, updatedAt });
      for (const change of groupChanges) {
        attemptedGroups.push(change);
        await syncStalwartGroupPrincipal({
          groupEmail: change.group.groupEmail, name: change.group.name, memberEmails: change.members,
        });
        batch.update(change.ref, { memberEmails: change.members, routingStatus: 'active', updatedAt });
      }
      await batch.commit();
    } catch (error) {
      const rollback = await Promise.allSettled([
        syncAliases(originalAliases),
        ...attemptedGroups.map(change => syncStalwartGroupPrincipal({
          groupEmail: change.group.groupEmail, name: change.group.name, memberEmails: change.previous,
        }).catch(async failure => {
          await change.ref.update({ routingStatus: 'failed' });
          throw failure;
        })),
      ]);
      if (rollback.some(result => result.status === 'rejected')) {
        throw new Error('Alias change failed and Stalwart rollback could not be confirmed.');
      }
      throw error;
    }

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: `MAIL_ALIAS_${action.toUpperCase()}`,
      target: userData.primaryEmail,
      metadata: { userId, aliases: currentAliases },
    });

    return {
      success: true,
      data: { aliases: currentAliases, updatedAt },
    };
  } catch (error: any) {
    return actionFailure(error, 'Failed to update email aliases.', 'email-service');
  } finally {
    await releaseRouting?.();
  }
}

export async function listMailGroups(idToken: string, orgId: string) {
  if (!orgId) return { success: false, error: 'Missing organization ID.' };
  try {
    await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Read', 'Email: Add', 'Email: Admin']);
    const snap = await adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailGroups')
      .get();

    const groups: MailGroupRecord[] = snap.docs.map((doc) => {
      const d = doc.data();
      return {
        id: doc.id,
        name: d.name || '',
        groupEmail: d.groupEmail || '',
        orgUnitPath: d.orgUnitPath || '/',
        memberEmails: Array.isArray(d.memberEmails) ? d.memberEmails : [],
        routingStatus: d.routingStatus === 'pending' || d.routingStatus === 'failed' || d.routingStatus === 'active' ? d.routingStatus : undefined,
        createdAt: toIsoSafe(d.createdAt),
        updatedAt: toIsoSafe(d.updatedAt),
      };
    });

    groups.sort((a, b) => a.name.localeCompare(b.name));

    return { success: true, data: groups };
  } catch (error: any) {
    return actionFailure(error, 'Failed to list groups.', 'email-service');
  }
}

export async function createMailGroup(
  idToken: string,
  orgId: string,
  payload: {
    name: string;
    emailPrefix: string;
    orgUnitPath?: string;
    memberEmails?: string[];
  }
) {
  if (!orgId) return { success: false, error: 'Missing organization ID.' };
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const { uid, email, orgData } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);
    const domain = await assertActiveMailDomainBinding(orgId, orgData);

    const nameCheck = validateAndSanitizeInput(payload.name || '', 'Group name', {
      required: true,
      maxLength: 80,
    });
    if (!nameCheck.isValid) {
      return { success: false, error: nameCheck.error };
    }

    const prefixCheck = validateEmailLocalPart(payload.emailPrefix, 'Group address prefix');
    if (!prefixCheck.valid) {
      return { success: false, error: prefixCheck.error };
    }

    const groupEmail = `${prefixCheck.prefix}@${domain}`;
    releaseRouting = await reserveMailRoutingChange(orgId, [groupEmail]);
    const conflict = await isEmailAddressTakenInOrg(orgId, groupEmail);
    if (conflict) {
      return { success: false, error: conflict };
    }

    const name = nameCheck.sanitized;
    const orgUnitPath = stripScripts(payload.orgUnitPath || '/', { maxLength: 64 }) || '/';
    const rawMembers = (payload.memberEmails || [])
      .map((m) => String(m || '').toLowerCase().trim())
      .filter(Boolean);
    if (rawMembers.length > MAX_MEMBERS_PER_GROUP) {
      return {
        success: false,
        error: `A group cannot exceed ${MAX_MEMBERS_PER_GROUP} member addresses.`,
      };
    }
    const invalidMembers = rawMembers.filter((m) => !isValidEmailAddress(m));
    if (invalidMembers.length > 0) {
      return {
        success: false,
        error: `Invalid member email address: ${invalidMembers[0]}`,
      };
    }
    const memberEmails = Array.from(new Set(rawMembers));

    await validateGroupDestinations(orgId, groupEmail, memberEmails, orgData.mailApprovedForwardingAddresses);
    const now = new Date().toISOString();

    const docRef = await adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailGroups')
      .add({
        name,
        groupEmail,
        orgUnitPath,
        memberEmails,
        routingStatus: 'pending',
        createdAt: now,
        updatedAt: now,
      });

    try {
      await syncStalwartGroupPrincipal({ groupEmail, name, memberEmails, isCreate: true });
      await docRef.update({ routingStatus: 'active' });
    } catch (error) {
      await docRef.delete().catch(() => docRef.update({ routingStatus: 'failed' }).catch(() => undefined));
      throw error;
    }

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: 'MAIL_GROUP_CREATED',
      target: groupEmail,
      metadata: { groupId: docRef.id, memberCount: memberEmails.length },
    });

    return {
      success: true,
      data: {
        id: docRef.id,
        name,
        groupEmail,
        orgUnitPath,
        memberEmails,
        routingStatus: 'active' as const,
        createdAt: now,
        updatedAt: now,
      },
    };
  } catch (error: any) {
    return actionFailure(error, 'Failed to create group.', 'email-service');
  } finally {
    await releaseRouting?.();
  }
}

export async function updateMailGroup(
  idToken: string,
  orgId: string,
  groupId: string,
  payload: {
    name?: string;
    orgUnitPath?: string;
    memberEmails?: string[];
  }
) {
  if (!orgId || !groupId) return { success: false, error: 'Missing parameters.' };
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const { uid, email, orgData } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);
    await assertActiveMailDomainBinding(orgId, orgData);
    releaseRouting = await reserveMailRoutingChange(orgId);
    const groupRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailGroups')
      .doc(groupId);

    const groupDoc = await groupRef.get();
    if (!groupDoc.exists) {
      return { success: false, error: 'Group not found.' };
    }

    const current = groupDoc.data()!;
    let name = current.name;
    if (payload.name !== undefined) {
      const nameCheck = validateAndSanitizeInput(payload.name, 'Group name', {
        required: true,
        maxLength: 80,
      });
      if (!nameCheck.isValid) {
        return { success: false, error: nameCheck.error };
      }
      name = nameCheck.sanitized;
    }

    const orgUnitPath =
      payload.orgUnitPath !== undefined
        ? stripScripts(payload.orgUnitPath, { maxLength: 64 }) || '/'
        : current.orgUnitPath || '/';

    let memberEmails: string[];
    if (payload.memberEmails !== undefined) {
      const rawMembers = payload.memberEmails
        .map((m) => String(m || '').toLowerCase().trim())
        .filter(Boolean);
      if (rawMembers.length > MAX_MEMBERS_PER_GROUP) {
        return {
          success: false,
          error: `A group cannot exceed ${MAX_MEMBERS_PER_GROUP} member addresses.`,
        };
      }
      const invalidMembers = rawMembers.filter((m) => !isValidEmailAddress(m));
      if (invalidMembers.length > 0) {
        return {
          success: false,
          error: `Invalid member email address: ${invalidMembers[0]}`,
        };
      }
      memberEmails = Array.from(new Set(rawMembers));
    } else {
      memberEmails = Array.isArray(current.memberEmails) ? current.memberEmails : [];
    }

    await validateGroupDestinations(orgId, current.groupEmail, memberEmails, orgData.mailApprovedForwardingAddresses);
    const updatedAt = new Date().toISOString();
    await groupRef.update({
      name,
      orgUnitPath,
      memberEmails,
      updatedAt,
      routingStatus: 'pending',
    });

    try {
      await syncStalwartGroupPrincipal({ groupEmail: current.groupEmail, name, memberEmails, isCreate: false });
      await groupRef.update({ routingStatus: 'active' });
    } catch (error) {
      await groupRef.update({ routingStatus: 'failed' });
      throw error;
    }

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: 'MAIL_GROUP_UPDATED',
      target: current.groupEmail,
      metadata: { groupId, memberCount: memberEmails.length },
    });

    return {
      success: true,
      data: {
        id: groupId,
        name,
        groupEmail: current.groupEmail,
        orgUnitPath,
        memberEmails,
        routingStatus: 'active' as const,
        updatedAt,
      },
    };
  } catch (error: any) {
    return actionFailure(error, 'Failed to update group.', 'email-service');
  } finally {
    await releaseRouting?.();
  }
}

export async function deleteMailGroup(idToken: string, orgId: string, groupId: string) {
  if (!orgId || !groupId) return { success: false, error: 'Missing parameters.' };
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const { uid, email, orgData } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin']);
    await assertActiveMailDomainBinding(orgId, orgData);
    releaseRouting = await reserveMailRoutingChange(orgId);
    const groupRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailGroups')
      .doc(groupId);

    const groupDoc = await groupRef.get();
    if (!groupDoc.exists) {
      return { success: false, error: 'Group not found.' };
    }
    const groupEmail = groupDoc.data()?.groupEmail || null;

    if (groupEmail) {
      const cleanEmail = groupEmail.toLowerCase().trim();
      const mlResponses = await callStalwartJmap([
        ['x:MailingList/get', { accountId: 'b', ids: null }, 'mlList'],
      ]);
      const mlList: any[] = mlResponses.find((r) => r[0] === 'x:MailingList/get')?.[1]?.list || [];
      const existingMl = mlList.find(
        (m) => (m.emailAddress || '').toLowerCase() === cleanEmail
      );
      if (existingMl?.id) {
        const delRes = await callStalwartJmap([
          ['x:MailingList/set', { accountId: 'b', destroy: [existingMl.id] }, 'delMl'],
        ]);
        const delResp = delRes.find((r) => r[0] === 'x:MailingList/set' && r[2] === 'delMl')?.[1];
        if (delResp?.notDestroyed?.[existingMl.id]) {
          const errDesc =
            delResp.notDestroyed[existingMl.id]?.description ||
            delResp.notDestroyed[existingMl.id]?.type ||
            'Mail server failed to delete mailing list.';
          throw new Error(String(errDesc));
        }
      }
      await dispatchStalwartApi(
        'DELETE',
        `/api/principal/${encodeURIComponent(cleanEmail)}`
      );
    }

    await groupRef.delete();

    await logMailAuditEvent({
      orgId,
      actorUid: uid,
      actorEmail: email,
      action: 'MAIL_GROUP_DELETED',
      target: groupEmail || groupId,
      metadata: { groupId },
    });

    return { success: true };
  } catch (error: any) {
    return actionFailure(error, 'Failed to delete group.', 'email-service');
  } finally {
    await releaseRouting?.();
  }
}
