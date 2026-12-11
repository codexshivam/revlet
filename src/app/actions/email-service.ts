'use server';

import * as org_units from '@/lib/email/org-units';
import * as groups from '@/lib/email/groups';
import * as mailboxes from '@/lib/email/mailboxes';
import * as domains from '@/lib/email/domains';

export type { MailRequiredDnsRecord } from '@/lib/email/types';

export type { MailUserRecord } from '@/lib/email/types';

export type { MailOrgUnit } from '@/lib/email/org-units';

export async function listMailOrgUnits(...args: Parameters<typeof org_units.listMailOrgUnits>) {
  return org_units.listMailOrgUnits(...args);
}

export async function createMailOrgUnit(...args: Parameters<typeof org_units.createMailOrgUnit>) {
  return org_units.createMailOrgUnit(...args);
}

export async function deleteMailOrgUnit(...args: Parameters<typeof org_units.deleteMailOrgUnit>) {
  return org_units.deleteMailOrgUnit(...args);
}

export type { MailGroupRecord } from '@/lib/email/groups';

export async function manageMailUserAlias(...args: Parameters<typeof groups.manageMailUserAlias>) {
  return groups.manageMailUserAlias(...args);
}

export async function listMailGroups(...args: Parameters<typeof groups.listMailGroups>) {
  return groups.listMailGroups(...args);
}

export async function createMailGroup(...args: Parameters<typeof groups.createMailGroup>) {
  return groups.createMailGroup(...args);
}

export async function updateMailGroup(...args: Parameters<typeof groups.updateMailGroup>) {
  return groups.updateMailGroup(...args);
}

export async function deleteMailGroup(...args: Parameters<typeof groups.deleteMailGroup>) {
  return groups.deleteMailGroup(...args);
}

export async function listMailUsers(...args: Parameters<typeof mailboxes.listMailUsers>) {
  return mailboxes.listMailUsers(...args);
}

export async function createMailUser(...args: Parameters<typeof mailboxes.createMailUser>) {
  return mailboxes.createMailUser(...args);
}

export async function updateMailUserAccount(...args: Parameters<typeof mailboxes.updateMailUserAccount>) {
  return mailboxes.updateMailUserAccount(...args);
}

export async function resetMailUserPassword(...args: Parameters<typeof mailboxes.resetMailUserPassword>) {
  return mailboxes.resetMailUserPassword(...args);
}

export async function resetMailUserMfa(...args: Parameters<typeof mailboxes.resetMailUserMfa>) {
  return mailboxes.resetMailUserMfa(...args);
}

export async function toggleMailUserSuspend(...args: Parameters<typeof mailboxes.toggleMailUserSuspend>) {
  return mailboxes.toggleMailUserSuspend(...args);
}

export async function deleteMailUserAccount(...args: Parameters<typeof mailboxes.deleteMailUserAccount>) {
  return mailboxes.deleteMailUserAccount(...args);
}

export async function recoverMailUserAccount(...args: Parameters<typeof mailboxes.recoverMailUserAccount>) {
  return mailboxes.recoverMailUserAccount(...args);
}

export type { BulkImportUserRow } from '@/lib/email/mailboxes';

export async function bulkCreateMailUsers(...args: Parameters<typeof mailboxes.bulkCreateMailUsers>) {
  return mailboxes.bulkCreateMailUsers(...args);
}

export async function getMailServiceState(...args: Parameters<typeof domains.getMailServiceState>) {
  return domains.getMailServiceState(...args);
}

export async function activateMailService(...args: Parameters<typeof domains.activateMailService>) {
  return domains.activateMailService(...args);
}

export async function deactivateMailService(...args: Parameters<typeof domains.deactivateMailService>) {
  return domains.deactivateMailService(...args);
}

export async function syncMailDnsRecords(...args: Parameters<typeof domains.syncMailDnsRecords>) {
  return domains.syncMailDnsRecords(...args);
}

export async function updateMailCatchAll(...args: Parameters<typeof domains.updateMailCatchAll>) {
  return domains.updateMailCatchAll(...args);
}

export async function setMailImapPopPolicy(...args: Parameters<typeof domains.setMailImapPopPolicy>) {
  return domains.setMailImapPopPolicy(...args);
}


export async function listAccountDomains(...args: Parameters<typeof domains.listAccountDomains>) {
  return domains.listAccountDomains(...args);
}

export async function addAccountDomain(...args: Parameters<typeof domains.addAccountDomain>) {
  return domains.addAccountDomain(...args);
}

export async function verifyAdditionalAccountDomain(...args: Parameters<typeof domains.verifyAdditionalAccountDomain>) {
  return domains.verifyAdditionalAccountDomain(...args);
}

export async function removeAccountDomain(...args: Parameters<typeof domains.removeAccountDomain>) {
  return domains.removeAccountDomain(...args);
}
