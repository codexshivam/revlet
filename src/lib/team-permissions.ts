export const ORG_ADMIN_PERMISSION = 'Org: Admin';
export const SECURITY_ADMIN_PERMISSION = 'Security: Admin';
export const COMPLIANCE_ADMIN_PERMISSION = 'Compliance: Admin';
export const HELP_DESK_ADMIN_PERMISSION = 'HelpDesk: Admin';

export const ADMIN_ALL_PERMISSIONS = [
  'Org: Admin',
  'Security: Admin',
  'Compliance: Admin',
  'HelpDesk: Admin',
  'Email: Admin',
] as const;

export type RbacRoleId =
  | 'ORG_ADMIN'
  | 'SECURITY_ADMIN'
  | 'COMPLIANCE_ADMIN'
  | 'HELP_DESK_ADMIN'
  | 'CUSTOM';

export const RBAC_ROLE_PRESETS: Array<{
  id: RbacRoleId;
  label: string;
  description: string;
  permissions: string[];
}> = [
  {
    id: 'ORG_ADMIN',
    label: 'Workspace Super Admin',
    description: 'Full access across all services, billing, team RBAC, security, and compliance.',
    permissions: ['Org: Admin', 'Security: Admin', 'Compliance: Admin', 'HelpDesk: Admin', 'Email: Admin'],
  },
  {
    id: 'SECURITY_ADMIN',
    label: 'Security Admin',
    description: 'Manage Quarantine Console, DLP rules, MFA policies, and SIEM audit exports.',
    permissions: ['Security: Admin', 'Email: Read'],
  },
  {
    id: 'COMPLIANCE_ADMIN',
    label: 'Compliance & eDiscovery Admin',
    description: 'Manage Legal Holds, eDiscovery exports, Transport/Mail Flow rules, and Audit logs.',
    permissions: ['Compliance: Admin', 'Email: Read'],
  },
  {
    id: 'HELP_DESK_ADMIN',
    label: 'Help Desk Admin',
    description: 'Reset user passwords, unsuspend accounts, and view directory & delivery diagnostics.',
    permissions: ['HelpDesk: Admin', 'Email: Read'],
  },
  {
    id: 'CUSTOM',
    label: 'Custom Service Permissions',
    description: 'Pick individual Email, Security, or Compliance permissions.',
    permissions: [],
  },
];

export const SERVICE_PERMISSION_OPTIONS = [
  { id: 'Email: Read', label: 'Email: Read', group: 'Email Service', description: 'View mailboxes, aliases, and delivery status' },
  { id: 'Email: Add', label: 'Email: Add', group: 'Email Service', description: 'Create mailboxes, aliases, and groups' },
  { id: 'Email: Admin', label: 'Email: Admin', group: 'Email Service', description: 'Full Email Service and quota administration' },
  { id: 'Security: Admin', label: 'Security: Admin', group: 'Security & Compliance', description: 'Manage DLP rules, Quarantine Console, MFA & SIEM' },
  { id: 'Compliance: Admin', label: 'Compliance: Admin', group: 'Security & Compliance', description: 'Manage Legal Hold, eDiscovery & Transport rules' },
  { id: 'HelpDesk: Admin', label: 'HelpDesk: Admin', group: 'Security & Compliance', description: 'Reset mailbox passwords & unlock/suspend users' },
] as const;

export const PERMISSION_GROUPS = ['Email Service', 'Security & Compliance'] as const;

export function escapeEmailFieldKey(email: string): string {
  return String(email || '')
    .toLowerCase()
    .trim()
    .replace(/[~*/\[\].]/g, '__DOT__');
}

export const BUILT_IN_PERMISSION_GROUPS = {
  SUPER_ADMIN: { label: 'Super Admin', permissions: ['Org: Admin'] },
  USER_MANAGEMENT_ADMIN: { label: 'User Management Admin', permissions: ['Accounts: Read', 'Accounts: Write', 'Accounts: Suspend', 'Accounts: Delete', 'Aliases: Manage'] },
  GROUPS_ADMIN: { label: 'Groups Admin', permissions: ['Groups: Read', 'Groups: Write', 'SharedInboxes: Read', 'SharedInboxes: Write'] },
  DOMAINS_COMPLIANCE_ADMIN: { label: 'Domains & Compliance Admin', permissions: ['Domains: Read', 'Domains: Manage', 'Security: Admin', 'Compliance: Admin'] },
  BILLING_ADMIN: { label: 'Billing Admin', permissions: ['Billing: Read', 'Billing: Manage'] },
  HELP_DESK_ADMIN: { label: 'Help Desk Admin', permissions: ['Accounts: Read', 'Accounts: ResetPassword', 'Accounts: Suspend'] },
} as const;

export const MAIL_ADMIN_PERMISSIONS = [...new Set<string>(
  Object.values(BUILT_IN_PERMISSION_GROUPS).flatMap(role => [...role.permissions]),
)].filter(permission => permission !== ORG_ADMIN_PERMISSION);

export type DomainScope = { mode: 'all' | 'specific'; domains: string[]; domainIds: string[] };

export const ALL_DOMAINS: DomainScope = { mode: 'all', domains: [], domainIds: [] };

export function normalizeStoredDomainScope(raw: unknown): DomainScope {
  if (raw === undefined) return ALL_DOMAINS;
  if (raw && typeof raw === 'object' && 'mode' in raw && raw.mode === 'all') return ALL_DOMAINS;
  const data = raw as Partial<DomainScope> | null;
  const normalize = (values: unknown) => !Array.isArray(values) ? [] : [...new Set(values.flatMap(value => {
    if (typeof value !== 'string') return [];
    const domain = value.trim().toLowerCase().replace(/\.$/, '');
    return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(domain) &&
      domain.length <= 253 ? [domain] : [];
  }))];
  const domainIds = data?.mode === 'specific' ? normalize(data.domainIds) : [];
  const domains = data?.mode === 'specific' ? normalize(data.domains) : [];
  return {
    mode: 'specific',
    domainIds,
    domains: Array.isArray(data?.domainIds) ? domains.filter(domain => domainIds.includes(domain)) : domains,
  };
}

export function permitsDomains(scope: DomainScope, targets: string[]) {
  return scope.mode === 'all' || (targets.length > 0 && targets.every(target => scope.domains.includes(target.trim().toLowerCase().replace(/\.$/, ''))));
}
