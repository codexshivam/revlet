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
