export function resolveMailRole(primaryLower: string, role: string, orgData: Record<string, any>) {
  const emailPermKey = primaryLower.replace(/\./g, '__DOT__');
  const orgPerms: string[] = Array.isArray(orgData.memberPermissions?.[emailPermKey])
    ? orgData.memberPermissions[emailPermKey]
    : [];
  let derivedRole = role || 'MEMBER';
  if (orgPerms.includes('*') || orgPerms.includes('Org: Admin')) derivedRole = 'ORG_ADMIN';
  else if (orgPerms.includes('Security: Admin')) derivedRole = 'SECURITY_ADMIN';
  else if (orgPerms.includes('Compliance: Admin')) derivedRole = 'COMPLIANCE_ADMIN';
  else if (orgPerms.includes('HelpDesk: Admin')) derivedRole = 'HELP_DESK_ADMIN';

  return derivedRole;
}
