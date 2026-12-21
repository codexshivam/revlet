export function offboardingAddresses(primary: string, aliases: string[], domain: string) {
  const addresses = new Set([primary, ...aliases].map(address => address.trim().toLowerCase()));
  if ([...addresses].some(address => address.split('@').length !== 2 || address.split('@')[1] !== domain)) {
    throw Error('Mailbox address outside verified domain');
  }
  return addresses;
}

export function retainedMembers<T>(members: T[], email: (item: T) => string, addresses: Set<string>) {
  return members.filter(item => !addresses.has(email(item).trim().toLowerCase()));
}

export function canRunScheduled(actor: Record<string, unknown> | undefined, job: Record<string, unknown>) {
  if (!actor || actor.status !== 'active' || actor.primaryEmail !== job.ownerEmail) return false;
  return !actor.offboardedAt || Date.parse(String(job.createdAt)) > Date.parse(String(actor.offboardedAt));
}

export function detachOrganization(data: Record<string,any>, orgId:string) {
  const ids:string[]=Array.isArray(data.organizationIds)?data.organizationIds:[data.organizationId];
  if(!ids.includes(orgId)) throw Error('Membership changed');
  const organizationIds=ids.filter(id=>id!==orgId);
  if(!organizationIds.length) return null;
  const orgPermissions={...data.orgPermissions};
  delete orgPermissions[orgId];
  if (organizationIds.some(id=>!Array.isArray(orgPermissions[id]))) throw Error('Review legacy membership separately');
  const permissions=Array.from(new Set(organizationIds.flatMap(id=>orgPermissions[id])));
  return {organizationIds,organizationId:organizationIds[0],orgPermissions,permissions,
    accessMode:permissions.includes('Org: Admin')?'admin':'services'};
}

// A partially offboarded mailbox must be resumable without reopening access.
export function mailboxLifecyclePolicy(offboardingPending: unknown) {
  const pending = Boolean(offboardingPending);
  return {
    canReactivate: !pending,
    canDelete: !pending,
    recoveryStatus: pending ? 'suspended' as const : 'active' as const,
  };
}
