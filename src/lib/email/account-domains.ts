import { adminDb } from '@/firebase/admin';

type Account = FirebaseFirestore.DocumentSnapshot;

export function primaryMailDomain(account: FirebaseFirestore.DocumentData | undefined): string {
  return String(account?.primaryDomain || account?.domain || '').trim().toLowerCase().replace(/\.$/, '');
}

export function emailDomain(address: string): string {
  const at = address.lastIndexOf('@');
  return at > 0 ? address.slice(at + 1).trim().toLowerCase() : '';
}

export function isMailAccountActive(account: FirebaseFirestore.DocumentData | undefined) {
  return account?.mailServiceActive === true && !['suspended', 'pending deletion'].includes(String(account.status).toLowerCase());
}

/** New bindings require an active domain record. A legacy binding identifies only its account's primary domain. */
export async function isActiveAccountDomain(
  account: Account,
  domain: string,
  binding?: FirebaseFirestore.DocumentSnapshot,
  requireSes = false,
  allowInactiveAccount = false,
): Promise<boolean> {
  if (!account.exists || !domain || domain.includes('/') || (!allowInactiveAccount && !isMailAccountActive(account.data()))) return false;
  const currentBinding = binding ?? await adminDb.collection('mailDomainBindings').doc(domain).get();
  if (!currentBinding.exists || currentBinding.id !== domain || currentBinding.get('orgId') !== account.id) return false;
  const domainId = currentBinding.get('domainId');
  if (!domainId) return domain === primaryMailDomain(account.data());
  if (domainId !== domain || currentBinding.get('status') !== 'active') return false;
  const record = await account.ref.collection('domains').doc(domainId).get();
  return record.get('domain') === domain && record.get('status') === 'active' &&
    (!requireSes || record.get('sesIdentityCreated') === true);
}

export async function resolveActiveMailAccount(domain: string): Promise<Account | null> {
  if (!domain || domain.includes('/')) return null;
  const binding = await adminDb.collection('mailDomainBindings').doc(domain).get();
  if (binding.exists) {
    const accountId = binding.get('orgId');
    if (typeof accountId !== 'string' || !accountId || accountId.includes('/')) return null;
    const account = await adminDb.collection('organizations').doc(accountId).get();
    return await isActiveAccountDomain(account, domain, binding) ? account : null;
  }
  const legacy = await adminDb.collection('organizations')
    .where('domain', '==', domain).where('mailServiceActive', '==', true).limit(2).get();
  if (legacy.size !== 1) return null;
  const account = legacy.docs[0];
  return !account.get('primaryDomainId') && isMailAccountActive(account.data()) ? account : null;
}

export async function activeAccountDomains(account: Account): Promise<Set<string>> {
  const active = new Set<string>();
  const data = account.data();
  if (!account.exists || !isMailAccountActive(data)) return active;
  const primary = primaryMailDomain(data);
  if (primary) {
    const binding = await adminDb.collection('mailDomainBindings').doc(primary).get();
    if (binding.exists ? await isActiveAccountDomain(account, primary, binding) : !account.get('primaryDomainId')) {
      active.add(primary);
    }
  }
  const domains = await account.ref.collection('domains').where('status', '==', 'active').get();
  const candidates = domains.docs.map(doc => doc.id).filter(domain => domain !== primary);
  await Promise.all(candidates.map(async domain => {
    if (await isActiveAccountDomain(account, domain)) active.add(domain);
  }));
  return active;
}

export async function validateAccountAliases(
  accountId: string,
  primaryAddress: string,
  input: string[],
): Promise<string[]> {
  if (!Array.isArray(input) || input.length > 100 || input.some(address => typeof address !== 'string')) {
    throw new Error('Enter up to 100 email aliases.');
  }
  const addresses = [...new Set(input.map(address => address.trim().toLowerCase()).filter(Boolean))];
  const account = await adminDb.collection('organizations').doc(accountId).get();
  const active = await activeAccountDomains(account);
  for (const address of addresses) {
    if (address === primaryAddress || address.length > 254 ||
        !/^[a-z0-9][a-z0-9._+-]{0,63}@[a-z0-9.-]+$/.test(address) || !active.has(emailDomain(address))) {
      throw new Error('Use a unique alias on an active domain in this workspace.');
    }
  }
  return addresses;
}
