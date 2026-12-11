import { activeAccountDomains, emailDomain, isActiveAccountDomain, validateAccountAliases } from './account-domains';
import { actionFailure } from '@/lib/security/api-error';
import { adminDb } from '@/firebase/admin';
import { FieldValue } from 'firebase-admin/firestore';
import type { DomainScope } from '@/lib/team-permissions';
import { assertAccountDomainScope, verifyUserAccountAccess } from '@/app/actions/auth-helper';
import { validateAndSanitizeInput, stripScripts } from '@/lib/security/sanitize';
import { buildStalwartMailingAliasMap, assertActiveMailDomainBinding, isEmailAddressTakenInOrg, reserveMailRoutingChange, logMailAuditEvent, callStalwartJmap, ensureStalwartDomainId, syncStalwartUserPrincipal } from '@/lib/mail-internal';
import { resolveOrgPlanTier } from '@/lib/revenuecat-plans';
import { isValidEmailAddress, toIsoSafe, validateEmailLocalPart } from './shared';

export interface MailGroupRecord {
  id: string;
  name: string;
  groupEmail: string;
  aliases?: string[];
  orgUnitPath: string;
  memberEmails: string[];
  routingStatus?: 'pending' | 'active' | 'failed';
  stalwartPrincipalId?: string;
  createdAt: string;
  updatedAt: string;
}

const MAX_ALIASES_PER_USER = 25;

const MAX_MEMBERS_PER_GROUP = 500;

async function syncStalwartGroupPrincipal(params: {
  groupEmail: string;
  name: string;
  memberEmails: string[];
  aliases?: string[];
  isCreate?: boolean;
  expectedPrincipalId?: string;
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
  const matches = mlList.filter(route => typeof route?.emailAddress === 'string' && route.emailAddress.trim().toLowerCase() === cleanEmail);
  if (matches.length > 1) throw new Error('The provider group route is ambiguous.');
  const existingMl = matches[0];
  if (existingMl && params.isCreate) throw new Error('A provider route already exists for this group address.');
  if (params.expectedPrincipalId && params.expectedPrincipalId !== existingMl?.id) {
    throw new Error('The group provider route could not be verified.');
  }

  const recipientsEntries = new Map<string, boolean>();
  for (const member of params.memberEmails || []) {
    const cleanMem = member.toLowerCase().trim();
    if (cleanMem && cleanMem !== '__proto__' && cleanMem !== 'constructor' && cleanMem !== 'prototype') {
      recipientsEntries.set(cleanMem, true);
    }
  }
  const aliasMap = params.aliases === undefined ? {} : { aliases: await buildStalwartMailingAliasMap(params.aliases) };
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
              ...aliasMap,
            },
          },
        },
        'createMl',
      ],
    ]);
    const created = result.find(([method, , tag]) => method === 'x:MailingList/set' && tag === 'createMl')?.[1]?.created?.ml0;
    if (typeof created?.id !== 'string' || !created.id) throw new Error('The mail server did not create the group.');
    return created.id as string;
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
              ...aliasMap,
            },
          },
        },
        'updMl',
      ],
    ]);
    const updated = result.find(([method, , tag]) => method === 'x:MailingList/set' && tag === 'updMl')?.[1]?.updated;
    if (!updated || !Object.hasOwn(updated, existingMl.id)) throw new Error('The mail server did not update the group.');
    return String(existingMl.id);
  }
}

async function validateGroupDestinations(
  orgId: string, groupEmail: string, members: string[], allowed: unknown,
  scope: DomainScope, previousMembers: string[] = [],
) {
  const account = await adminDb.collection('organizations').doc(orgId).get();
  const domains = await activeAccountDomains(account);
  const approved = new Set(Array.isArray(allowed)
    ? allowed.filter((address): address is string => typeof address === 'string').map((address) => address.toLowerCase().trim())
    : []);
  for (const member of members) {
    if (member === groupEmail || (!domains.has(emailDomain(member)) && !approved.has(member))) {
      throw new Error('Group recipients must be in this workspace or explicitly approved for external forwarding.');
    }
  }
  const touchedLocalDomains = [...members, ...previousMembers].map(emailDomain).filter(domain => domains.has(domain));
  if (touchedLocalDomains.length) assertAccountDomainScope(scope, touchedLocalDomains);
  const localMembers = members.filter(member => domains.has(emailDomain(member)));
  if (!localMembers.length) return;
  const users = await account.ref.collection('mailUsers').get();
  const activeAddresses = new Set(users.docs.flatMap((doc) => {
    const user = doc.data();
    if ((user.status || 'active') !== 'active' || user.deleted === true) return [];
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
  payload: { aliasPrefix?: string; targetAlias?: string; updatedAliasPrefix?: string; aliasDomain?: string }
) {
  if (!orgId || !userId) return { success: false, error: 'Missing parameters.' };
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const { uid, email, orgData, domainScope } = await verifyUserAccountAccess(idToken, orgId, ['Aliases: Manage', 'Email: Admin'], { scopedDirectoryRead: true });
    const domain = await assertActiveMailDomainBinding(orgId, orgData);

    const aliasDomain = payload.aliasDomain?.trim().toLowerCase() || emailDomain(payload.targetAlias || '') || domain;
    const requestedAliases = [payload.aliasPrefix, payload.updatedAliasPrefix]
      .filter((prefix): prefix is string => Boolean(prefix))
      .map(prefix => `${prefix}@${aliasDomain}`);
    releaseRouting = await reserveMailRoutingChange(orgId, [...requestedAliases, payload.targetAlias || '']);
    if (action !== 'remove' && aliasDomain !== domain) {
      const account = await adminDb.collection('organizations').doc(orgId).get();
      if (!await isActiveAccountDomain(account, aliasDomain)) {
        return { success: false, error: 'Choose an active domain in this workspace.' };
      }
    }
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
    const isDisabled = userData.status === 'suspended';
    const currentAliases: string[] = Array.isArray(userData.aliases) ? [...userData.aliases] : [];
    assertAccountDomainScope(domainScope, [emailDomain(userData.primaryEmail), ...currentAliases.map(emailDomain), ...(action === "remove" ? [] : [aliasDomain])]);
    const originalAliases = [...currentAliases];
    let oldAddress: string | undefined;
    let replacementAddress: string | undefined;

    if (action === 'add') {
      const isPaidPlan = resolveOrgPlanTier(orgData) === 'pro';
      if (!isPaidPlan && currentAliases.length >= MAX_ALIASES_PER_USER) {
        return {
          success: false,
          error: `Free plan allows up to ${MAX_ALIASES_PER_USER} aliases per email account. Upgrade to Paid for unlimited aliases.`,
        };
      }
      const prefixCheck = validateEmailLocalPart(payload.aliasPrefix || '', 'Alias username');
      if (!prefixCheck.valid) {
        return { success: false, error: prefixCheck.error };
      }
      const newAlias = `${prefixCheck.prefix}@${aliasDomain}`;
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
      const updatedAlias = `${prefixCheck.prefix}@${aliasDomain}`;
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
    for (const change of groupChanges) {
      if (change.group.routingStatus && change.group.routingStatus !== 'active') {
        throw new Error('Resolve the pending group route before changing this alias.');
      }
      assertAccountDomainScope(domainScope, [change.group.groupEmail, ...(change.group.aliases ?? [])].map(emailDomain));
    }
    if (groupChanges.length >= 500) throw new Error('Too many affected mail groups for one alias change.');

    const syncAliases = (aliases: string[]) => syncStalwartUserPrincipal({
      primaryEmail: userData.primaryEmail,
      displayName: userData.displayName || userData.firstName,
      orgUnitPath: userData.orgUnitPath || '/',
      aliases,
      domain,
      isCatchAllTarget: !isDisabled && orgData.mailCatchAllUserId === userId,
      disabled: isDisabled,
      paused: userData.status === 'paused',
      expectedPrincipalId: userData.stalwartAccountId || null,
    });

    const attemptedGroups: typeof groupChanges = [];
    try {
      await syncAliases(currentAliases);
      const batch = adminDb.batch();
      batch.update(userRef, { aliases: currentAliases, aliasDomains: [...new Set(currentAliases.map(emailDomain))], updatedAt });
      for (const change of groupChanges) {
        attemptedGroups.push(change);
        await syncStalwartGroupPrincipal({
          groupEmail: change.group.groupEmail, name: change.group.name, memberEmails: change.members,
          expectedPrincipalId: change.group.stalwartPrincipalId,
        });
        batch.update(change.ref, { memberEmails: change.members, routingStatus: 'active', updatedAt });
      }
      await batch.commit();
    } catch (error) {
      const rollback = await Promise.allSettled([
        syncAliases(originalAliases),
        ...attemptedGroups.map(change => syncStalwartGroupPrincipal({
          groupEmail: change.group.groupEmail, name: change.group.name, memberEmails: change.previous,
          expectedPrincipalId: change.group.stalwartPrincipalId,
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
    const { domainScope } = await verifyUserAccountAccess(idToken, orgId, ['Groups: Read', 'Groups: Write', 'Email: Read', 'Email: Add', 'Email: Admin'], { scopedDirectoryRead: true });
    const snap = await adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailGroups')
      .get();

    const groups: MailGroupRecord[] = snap.docs.filter(doc => domainScope.mode === 'all' ||
      [doc.get('groupEmail'), ...(doc.get('aliases') ?? [])].every(address => typeof address === 'string' && domainScope.domains.includes(emailDomain(address)))
    ).map((doc) => {
      const d = doc.data();
      return {
        id: doc.id,
        name: d.name || '',
        groupEmail: d.groupEmail || '',
        aliases: Array.isArray(d.aliases) ? d.aliases : [],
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
    aliases?: string[];
    orgUnitPath?: string;
    memberEmails?: string[];
  }
) {
  if (!orgId) return { success: false, error: 'Missing organization ID.' };
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const { uid, email, orgData, domainScope } = await verifyUserAccountAccess(idToken, orgId, ['Groups: Write', 'Email: Admin'], { scopedDirectoryRead: true });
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
    const aliases = await validateAccountAliases(orgId, groupEmail, payload.aliases ?? []);
    assertAccountDomainScope(domainScope, [domain, ...aliases.map(emailDomain)]);
    for (const address of [groupEmail, ...aliases]) {
      const conflict = await isEmailAddressTakenInOrg(orgId, address);
      if (conflict) return { success: false, error: conflict };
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

    if (memberEmails.some(member => aliases.includes(member))) return { success: false, error: 'A group cannot receive from its own alias.' };
    await validateGroupDestinations(orgId, groupEmail, memberEmails, orgData.mailApprovedForwardingAddresses, domainScope);
    const now = new Date().toISOString();

    const docRef = await adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailGroups')
      .add({
        name,
        groupEmail,
        primaryDomain: domain,
        aliases,
        aliasDomains: [...new Set(aliases.map(emailDomain))],
        orgUnitPath,
        memberEmails,
        routingStatus: 'pending',
        routeOwnershipUnconfirmed: true,
        createdAt: now,
        updatedAt: now,
      });

    try {
      const stalwartPrincipalId = await syncStalwartGroupPrincipal({ groupEmail, name, memberEmails, aliases, isCreate: true });
      await docRef.update({ routingStatus: 'active', stalwartPrincipalId, routeOwnershipUnconfirmed: FieldValue.delete() });
    } catch (error) {
      await docRef.update({ routingStatus: 'failed' }).catch(() => {});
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
        primaryDomain: domain,
        aliases,
        aliasDomains: [...new Set(aliases.map(emailDomain))],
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
    aliases?: string[];
  }
) {
  if (!orgId || !groupId) return { success: false, error: 'Missing parameters.' };
  let releaseRouting: (() => Promise<void>) | undefined;
  try {
    const { uid, email, orgData, domainScope } = await verifyUserAccountAccess(idToken, orgId, ['Groups: Write', 'Email: Admin'], { scopedDirectoryRead: true });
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
    const aliases: string[] = payload.aliases === undefined ? current.aliases ?? [] :
      await validateAccountAliases(orgId, current.groupEmail, payload.aliases);
    assertAccountDomainScope(domainScope, [current.groupEmail, ...(current.aliases ?? []),
      ...(current.routingPendingAliases ?? []), ...aliases].map(emailDomain));
    for (const alias of aliases) {
      const conflict = await isEmailAddressTakenInOrg(orgId, alias, undefined, groupId);
      if (conflict) return { success: false, error: conflict };
    }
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

    if (memberEmails.some(member => aliases.includes(member))) return { success: false, error: 'A group cannot receive from its own alias.' };
    await validateGroupDestinations(orgId, current.groupEmail, memberEmails, orgData.mailApprovedForwardingAddresses, domainScope, [...(current.memberEmails ?? []), ...(current.routingPendingMembers ?? [])]);
    const updatedAt = new Date().toISOString();
    await groupRef.update({
      routingStatus: 'pending',
      routingPendingAliases: [...new Set([...(current.routingPendingAliases ?? []), ...aliases])],
      routingPendingMembers: [...new Set([...(current.routingPendingMembers ?? []), ...memberEmails])],
    });

    try {
      const stalwartPrincipalId = await syncStalwartGroupPrincipal({
        groupEmail: current.groupEmail, name, memberEmails, aliases,
        isCreate: current.routeOwnershipUnconfirmed === true,
        expectedPrincipalId: typeof current.stalwartPrincipalId === 'string' ? current.stalwartPrincipalId : undefined,
      });
      await groupRef.update({
        name, orgUnitPath, memberEmails, updatedAt, aliases, aliasDomains: [...new Set(aliases.map(emailDomain))],
        routingStatus: 'active', routingPendingAliases: FieldValue.delete(), routingPendingMembers: FieldValue.delete(),
        stalwartPrincipalId, routeOwnershipUnconfirmed: FieldValue.delete(),
      });
    } catch (error) {
      await groupRef.update({ routingStatus: 'failed' }).catch(() => {});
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
        aliases,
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
    const { uid, email, orgData, domainScope } = await verifyUserAccountAccess(idToken, orgId, ['Groups: Write', 'Email: Admin'], { scopedDirectoryRead: true });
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
    assertAccountDomainScope(domainScope, [groupEmail || '', ...(groupDoc.get('aliases') ?? [])].map(emailDomain));

    if (groupEmail) {
      const cleanEmail = groupEmail.toLowerCase().trim();
      const mlResponses = await callStalwartJmap([
        ['x:MailingList/get', { accountId: 'b', ids: null }, 'mlList'],
      ]);
      const mlList = mlResponses.find(([method, , tag]) => method === 'x:MailingList/get' && tag === 'mlList')?.[1]?.list;
      if (!Array.isArray(mlList)) throw new Error('Could not verify the Stalwart mailing list.');
      const matches = mlList.filter((list: any) => list?.emailAddress?.trim().toLowerCase() === cleanEmail);
      if (matches.length > 1) throw new Error('Stalwart returned ambiguous mailing lists.');
      const existing = matches[0];
      if (existing) {
        const expected = groupDoc.get('stalwartPrincipalId');
        if (groupDoc.get('routeOwnershipUnconfirmed') === true || (expected && expected !== existing.id)) {
          throw new Error('The group provider route could not be verified.');
        }
        if (typeof existing.id !== 'string' || !existing.id) throw new Error('Invalid Stalwart mailing list ID.');
        const result = await callStalwartJmap([
          ['x:MailingList/set', { accountId: 'b', destroy: [existing.id] }, 'delMl'],
        ]);
        const deleted = result.find(([method, , tag]) => method === 'x:MailingList/set' && tag === 'delMl')?.[1];
        if (!deleted?.destroyed?.includes(existing.id) && deleted?.notDestroyed?.[existing.id]?.type !== 'notFound') {
          throw new Error('Stalwart did not confirm mailing list deletion.');
        }
      }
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
